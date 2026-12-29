import { useDesktopAgentRoute } from './active-agent-route.js';
import { ProjectLifecycleRecovery } from './ProjectLifecycleRecovery.js';
import { EditorStatusPage } from './EditorStatusPage.js';
import { buildCaptionWordRipple } from './caption-word-ripple.js';
import { openSavedFolderExportOriginal } from './saved-folder-export-original.js';
import { seedSceneVariables } from './seed-scene-text.js';
import { planSeedSceneClip } from './seed-scene-clip.js';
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
  type ReactNode,
} from 'react';
import type { DockviewApi, DockviewReadyEvent, IDockviewPanelProps } from 'dockview';
import { PanelTab } from './PanelTab.js';
import { PanelHeaderActions } from './PanelHeaderMenu.js';
import { WorkspaceDock } from './WorkspaceDock.js';
import {
  EditorPanelContext,
  currentMissingMediaReviewRequested,
  type AnimationGraphFocusRequest,
  type DecodedPreviewFrame,
  type EditorPanelContextValue,
  type EditorRuntimeState,
  type GuardedBrowserStorage,
  type ToastAction,
} from './editor-panel-context.js';
export { EditorPanelContext };
export type { AnimationGraphFocusRequest };
import { AppMenuBar, itemDisabled, type AppMenuActionResult } from './AppMenuBar.js';
import { panelIdFromMenuAction, type AppMenuActionId } from './app-menu.js';
import {
  createHtmlMediaDecoder,
  createHtmlVideoMediaClock,
  PlaybackDiagnosticsSession,
  PlaybackScheduler,
  setHtmlMediaSource,
  videoFrameNodeFromDecoded,
  withVideoFrameNodes,
  type DecodedFrame,
  type HtmlMediaDecoder,
  type ImageDataLike,
  type MediaClock,
  type PlaybackDiagnosticsSnapshot,
  type VideoFramePresentationMetadata,
} from '@joy-media/playback-engine';
import type { VideoFrameNode } from '@joy-media/render-ir';
import { toggleSelection } from '@joy-media/timeline-engine';
import { buildDuplicateSelectionTransaction } from './timeline-clip-interaction.js';
import { inspectorClipTitle } from './inspector-title.js';
import { readPlayheadMemory, writePlayheadMemory } from './playhead-memory.js';
import { hiddenClipIds } from './timeline-hidden-clips.js';
import { hasClipOwnedStillController } from './media-observation/clip-owned-still-controller.js';
import type { TimelineTrackView, TimelineViewport } from '@joy-media/timeline-engine';
import { exportFrameCount, validateH264ExportDimensions } from '@joy-media/job-protocol';
import { frameStartUs } from '@joy-media/project-schema';
import {
  markedExportDependencies,
  markedExportOwnerMatches,
  markedFrameTime,
  planStudioMarkedExport,
  type MarkedExportOwner,
  type StudioMarkedRange,
} from './studio-marked-export.js';
import { runSelectedRangeQueue, selectedRootExportRanges } from './studio-selection-export.js';
import type {
  CommandTransaction,
  GraphTransaction,
  ArtifactTransaction,
} from '@joy-media/commands';
import { buildEditorContext } from '@joy-media/agent-tools';
import type { PanelId } from './workspace.js';
import type {
  AnimationDescriptorV1,
  AssetRecordV1,
  AnimatablePropertyV1,
  Clip,
  Composition,
  ExportPresetId,
  JoyProjectV1,
  SpikeProject,
  SpeedCurvePlacement,
  VideoClip,
  VisualObjectV1,
} from '@joy-media/project-schema';
import { emptyLookInstancesDocument, normalizePlaybackRate } from '@joy-media/project-schema';
import { BUILT_IN_LOOK_PACKS } from '@joy-media/motion-core';
import { sessionProviderFor } from './joy-agent/provider-call.js';
import { isJoyAgentProviderId } from './joy-agent/protocol.js';
import { isLoopbackOrLocalHost } from './joy-agent/transfer-controls.js';
import { sourceTimeForTransitionSample } from './transition-source-time.js';
import { seekUsForSource, type SeekFrameTiming } from './export-seek-target.js';
import { markOverridesFromCommittedKeys } from './joy-agent/look-instance-operations.js';
import {
  assertVisualObjectOwnerLocks,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import {
  buildMediaFitTransaction,
  drawnAssetId,
  mediaFitSelection,
} from './media-fit-transform.js';
import {
  evaluateCameraExpressionTransform,
  evaluateAudioBusAtTime,
  evaluateAudioClipAtTime,
  evaluateProjectAudioAtTime,
} from '@joy-media/evaluator';
import { buildRenderFrameIR, type ResolvedObject } from '@joy-media/visual-object-renderer';
import { registerBuiltins, effectRegistry } from '@joy-media/visual-effects';
import {
  createAnimatedImageFrameSource,
  type AnimatedImageFrameSource,
} from './animated-image-decoder.js';
import {
  canonicalStagedExportMimeType,
  canVerifyDeliveryCodec,
  createRenderExportJobPayload,
  exportAudioNormalization,
  exportRequestedFrameRate,
  exportVideoCodec,
} from './export-job-request.js';
import { exportProjectFilenameStem } from './export-filename.js';
import { exportSavedStillPng } from './export-saved-still.js';
import {
  assertLegacyExportOccurrencesUnambiguous,
  exportOccurrenceKey,
  getExportOccurrenceValue,
  setExportOccurrenceValue,
  exportTransitionOccurrenceAt,
  indexExportOccurrences,
  type ExportTransitionOccurrence,
} from './export-occurrences.js';
import { assertSavedProjectExportCurrent, awaitExportSave } from './export-saved-project-guard.js';
import { CompositionFrameRate } from './CompositionFrameRate.js';
import { applyCompositionFrameRate } from './composition-frame-rate.js';
import { applyCanvasDimensions, applyExportPresetSelection } from './export-format-actions.js';
import { CANVAS_FORMAT_POPOVER_ID, CanvasFormatPopover } from './CanvasFormatMenu.js';
import { CanvasReframeDialog } from './CanvasReframeDialog.js';
import {
  canvasReframeIsCameraFramed,
  canvasReframeSkippedObjectCount,
  shouldAskCanvasReframe,
  type CanvasReframeMode,
  type CanvasSize,
} from './canvas-reframe.js';
import {
  readCanvasReframePreference,
  writeCanvasReframePreference,
} from './canvas-reframe-preference.js';
import { canvasFormatReadout } from './canvas-format.js';
import { useExportPresetSelection } from './use-export-preset-selection.js';
import {
  exportPresetMismatchMessage,
  exportPresetCanvasSize,
  isExportPresetId,
  resolveExportSettings,
} from './export-presets.js';
import { inspectImageAnimation } from './animated-image-metadata.js';
import {
  clearMediaSource,
  revokeDetachedObjectUrl,
  type MediaObjectUrlConsumer,
} from './media-object-url.js';
import { createExportUrlRetention } from './export-url-retention.js';
import { useOwnedLifecycleResource } from './joy-agent/ui/use-owned-resource.js';
import {
  activePreparedExportClipsAt,
  hasRenderableExportMedia,
  isExportDurationTimelineClip,
  isExportVisualTimelineClip,
  isSyntheticScene3dAssetRecord,
  missingColorLutExportDependencies,
} from './export-media-readiness.js';
import type {
  Scene3dFrameSurfaceRenderer as Scene3dFrameSurfaceRendererType,
  withSceneOccurrenceNodes as WithSceneOccurrenceNodesFn,
} from './scene-frame-surface.js';

registerBuiltins();

/** One in-memory activity store for this editor instance; never persisted. */
export const appAgentPresenceStore = createAgentPresenceStore();

/**
 * A human document edit invalidates any staged agent preview. Keep the
 * activity handoff alive so the user can still see which surface was active,
 * but remove the preview marker until the agent produces a new revision-bound
 * proposal.
 */
function invalidateAgentPreviewAfterEdit(session: EditorSession): void {
  appAgentPreviewStore.clear();
  appAgentPresenceStore.invalidatePreview(session.historyCursorSequence);
}

/** The timeline acknowledges only the immutable preview bundle it committed. */
function acknowledgeTimelineAgentPreview(runId: string, bundleVersion: number): void {
  appAgentPreviewStore.acknowledgeRender(runId, bundleVersion, 'timeline');
}

/**
 * Dockview keeps inactive tab content mounted. A real renderer paint in that
 * cache is not owner-visible evidence, so preview acknowledgement requires
 * Dockview's selected-and-visible semantic state. `isActive` tracks the
 * globally focused group and would incorrectly hide an on-screen Monitor
 * whenever the owner focuses the Composer.
 */
function isOwnerVisibleDockviewPanel(api: IDockviewPanelProps['api']): boolean {
  return api.isVisible;
}

/**
 * A panel that was closed with its tab button comes back in the group it was seeded in, at its old place in the
 * tab row, not in whichever group happens to have focus.
 */
const SEEDED_TAB_NEIGHBOURS: Readonly<Record<string, readonly string[]>> = {
  media: ['effects'],
  effects: ['media'],
  inspector: ['scene3d', 'audio', 'jobs'],
  scene3d: ['inspector', 'audio', 'jobs'],
  audio: ['inspector', 'scene3d', 'jobs'],
  jobs: ['inspector', 'scene3d', 'audio'],
  timeline: ['flow'],
  flow: ['timeline'],
  'shot-board': ['monitor'],
  monitor: ['shot-board'],
};
const SEEDED_FIRST_TABS: ReadonlySet<string> = new Set(['media', 'inspector', 'timeline']);
const WINDOW_MENU_PANEL_CONTENT: Partial<Record<string, string>> = {
  media: '.feature-hub--create',
  monitor: '.monitor-panel',
  timeline: '.timeline-panel',
  inspector: '.inspector-panel',
};

function seededTabPosition(
  api: DockviewApi,
  panelId: string,
): {
  readonly position?: {
    readonly referencePanel: string;
    readonly direction: 'within';
    readonly index?: number;
  };
} {
  const neighbour = (SEEDED_TAB_NEIGHBOURS[panelId] ?? []).find(
    (id) => api.getPanel(id) !== undefined,
  );
  if (neighbour === undefined) return {};
  return {
    position: {
      referencePanel: neighbour,
      direction: 'within',
      ...(SEEDED_FIRST_TABS.has(panelId) ? { index: 0 } : {}),
    },
  };
}

function useOwnerVisibleDockviewPanel(api: IDockviewPanelProps['api']): boolean {
  const [ownerVisible, setOwnerVisible] = useState(() => isOwnerVisibleDockviewPanel(api));
  useEffect(() => {
    const sync = () => setOwnerVisible(isOwnerVisibleDockviewPanel(api));
    sync();
    const visibilitySubscription = api.onDidVisibilityChange(sync);
    return () => {
      visibilitySubscription.dispose();
    };
  }, [api]);
  return ownerVisible;
}

const CLIP_FRAME_CACHE_MAX_BYTES = 64 * 1024 * 1024;

function estimateImageDataBytes(bitmap: ImageDataLike): number {
  const width = Math.max(0, Number.isFinite(bitmap.width) ? bitmap.width : 0);
  const height = Math.max(0, Number.isFinite(bitmap.height) ? bitmap.height : 0);
  return Math.max(1, width * height * 4);
}
/** Pinned Look definitions by id — for mapping a committed keyframe back to a Look binding. */
const LOOK_DEFINITIONS_BY_ID = new Map(BUILT_IN_LOOK_PACKS.map((pack) => [pack.id, pack]));
const ShortcutEditor = lazy(() =>
  import('./ShortcutEditor.js').then((module) => ({ default: module.ShortcutEditor })),
);
const AssetLibrarySettingsDialog = lazy(() =>
  import('./AssetLibrarySettingsDialog.js').then((module) => ({
    default: module.AssetLibrarySettingsDialog,
  })),
);
const JoyAgentSettingsDialog = lazy(() =>
  import('./JoyAgentSettingsDialog.js').then((module) => ({
    default: module.JoyAgentSettingsDialog,
  })),
);
const UnifiedSettingsDialog = lazy(() =>
  import('./UnifiedSettingsDialog.js').then((module) => ({
    default: module.UnifiedSettingsDialog,
  })),
);
const PersonalGenerationStudio = lazy(() =>
  import('./PersonalGenerationStudio.js').then((module) => ({
    default: module.PersonalGenerationStudio,
  })),
);

interface LoadedFinalEncodedExportVerifier {
  readonly verifier: FinalEncodedExportVerifier;
  readonly decoderVersion: string;
}

/**
 * The final-file verifier uses a browser media decoder and is relevant only
 * after the Worker returns a completed Blob. Keep it out of the editor's
 * initial chunk; a failed lazy load is surfaced as verification-required and
 * can be retried, never treated as a completed export.
 */
const LAZY_FINAL_ENCODED_EXPORT_DECODER_VERSION =
  'joy-browser-final-encoded-export-decoder-v1' as const;
let finalEncodedExportVerifierLoad: Promise<LoadedFinalEncodedExportVerifier> | undefined;

function loadFinalEncodedExportVerifier(): Promise<LoadedFinalEncodedExportVerifier> {
  if (finalEncodedExportVerifierLoad !== undefined) return finalEncodedExportVerifierLoad;
  const loading = Promise.all([
    import('./media-observation/render-verification.js'),
    import('./media-observation/final-encoded-export-decoder.js'),
  ]).then(([verifierModule, decoderModule]) =>
    Object.freeze({
      verifier: verifierModule.createFinalEncodedExportVerifier({
        decoder: decoderModule.createBrowserFinalEncodedExportDecoder(),
        // The immutable App manifest accepts the verifier's documented full
        // bounded PTS ceiling. Avoid an accidental lower default cap turning
        // an otherwise valid long-form final MP4 into an invalid request.
        maxPresentationPts: verifierModule.MAX_FINAL_ENCODED_PRESENTATION_PTS,
        // The Landscape 4K preset exports 3840 x 2160. The default frame cap is 1920 x 1080, which blocked the
        // final check of every 4K export ("decoder-policy") after the file was already written.
        maxFramePixels: verifierModule.MAX_FINAL_ENCODED_FRAME_PIXELS,
        maxDecodedPixelBytes: verifierModule.MAX_FINAL_ENCODED_PIXEL_BYTES,
      }),
      decoderVersion: decoderModule.FINAL_ENCODED_EXPORT_BROWSER_DECODER_VERSION,
    }),
  );
  finalEncodedExportVerifierLoad = loading;
  // Do not pin a transient chunk/network failure across a user retry.
  void loading.catch(() => {
    if (finalEncodedExportVerifierLoad === loading) finalEncodedExportVerifierLoad = undefined;
  });
  return loading;
}

import type { BrowserPixiRenderer } from '@joy-media/renderer-pixi/browser';
import {
  BROWSER_DOWNLOAD_URL_RETENTION_MS,
  downloadBrowserMp4,
  selectBrowserMp4MimeType,
  triggerBrowserDownload,
  type BrowserExportManifest,
  type BrowserExportResult,
} from '@joy-media/renderer-pixi/browser-export';
import type { OfflineMp4Capability } from './offline-mp4-export.js';
import { HtmlSceneSurfaceCache, resolveHtmlSceneObjectTimesUs } from './html-scene-surfaces.js';
import { EMPTY_EDITOR_STATE, searchActions, selectedClipSupportsSpeed } from './editor-state.js';
import { EditorSession } from './editor-session.js';
import { loadTimelineAssetBlob, mountTimelineMediaCache } from './timeline-media-cache.js';
import type { ProjectWaveformWitness } from './witnessed-waveform.js';
import { createMissingMediaHost, type MissingMediaHost } from './missing-media-host.js';
import { usePublishedValue } from './published-resolver.js';
import { missingAssetIdSet, type MissingMediaEntry } from './missing-media.js';
import type { ReplacementVerdict } from './media-relink.js';
import { restoreDesktopOriginal } from './desktop-exact-relink.js';
import type { ProjectWriterHandle } from './project-writer.js';
import { runReleaseObserverTimelineProbe } from './release-observer-timeline.js';
import {
  prepareTimelinePresentation,
  pruneOrphanedTextPresentations,
} from './timeline-presentation.js';
import type { TimelineClipCopy, TimelineMediaPlacement } from './timeline-media-placement.js';
import { TimelinePanel, type TimelinePickerBatch, type TimelineEditTool } from './TimelinePanel.js';
import { dispatchTimelineEditGesture } from './commands/timeline-commands.js';
import type { DroppedImportProgressState } from './DroppedImportProgress.js';
import {
  buildTimelineMediaImportTransaction,
  sortDroppedMediaFiles,
  type DroppedFilesTarget,
} from './timeline-media-import.js';
import { buildTimelineElementDocument } from './place-timeline-element.js';
import {
  nextProfessionalTrackId,
  professionalTrackLabel,
  timelinePlaybackTracks,
} from './timeline-track-family.js';
import { clipNameFromMedia, clipNameWithoutExtension } from './media-label.js';
import { findFirstPartyScene } from '@joy-media/html-scene-runtime/first-party';
import { nextTimelineMarkerId, nextTimelineMarkerLabel } from './timeline-marker-id.js';
import { buildTimelineDeletePlan } from './delete-timeline-elements.js';
import {
  buildTimelineCutPlan,
  buildTimelinePastePlan,
  copyTimelineClips,
  projectIdsInUse,
  timelinePastePlacements,
} from './timeline-clip-clipboard.js';
import { DualLensPanel } from './DualLensPanel.js';
import { buildDualLensProjection } from './dual-lens-model.js';
import { primaryNodeIdForClip, type LensRevealRequest } from './dual-lens-reveal.js';
import { buildDataLanes } from './data-lanes.js';
import { SpecialistReviewPanel } from './SpecialistReviewPanel.js';
import { ProjectLibrary } from './ProjectLibrary.js';
import {
  clearActiveProjectId,
  getCatalogProject,
  loadActiveProjectId,
  saveActiveProjectId,
  upsertCatalogProject,
  type ProjectCatalogEntry,
} from './project-catalog.js';
import { createBlankProjectDocuments, seedsForCatalogEntry } from './project-factory.js';
import { fetchSampleBlob, registerSampleMedia } from './sample-media-cache.js';
import type { NewProjectSpec } from './new-project-format.js';
import {
  duplicateProject as duplicateProjectLifecycle,
  purgeProject as purgeProjectLifecycle,
  renameLocalProject,
  renameProject as renameProjectLifecycle,
  restoreProject as restoreProjectLifecycle,
  trashProject as trashProjectLifecycle,
} from './project-lifecycle.js';
import {
  createDesktopFolderProject,
  isProjectHeadProjectId,
  parseStoredProjectHeadWriteRequest,
  readDesktopProjectLifecycle,
  transitionDesktopProjectLifecycle,
} from './project-head-client.js';
import {
  createProjectPackage,
  createProjectPackageFromBundle,
  importProjectPackage,
  parseProjectPackage,
} from './project-package.js';
import {
  hydrateLegacyEditorSessionDraft,
  readCompleteEditorSessionBundle,
} from './editor-session-hydration.js';
import {
  CAPTION_BURN_IN_KEY,
  withCaptionBurnIn,
  withCaptionBurnInNodes,
} from './caption-burn-in.js';
import { SpeechCaptionsPanel } from './SpeechCaptionsPanel.js';
import { ProjectTitleEditor } from './components/ProjectTitleEditor.js';
import { libraryAudioAudition } from './library-audio-audition.js';

const VOICES_AUDITION_OWNER = Symbol('voices audition');
import { TextPanel, textObjectWithDraftText } from './TextPanel.js';
import {
  MonitorTextDraftControls,
  monitorTextSourceMatches,
  monitorTextValue,
  useMonitorTextDraft,
  type MonitorTextDraft,
} from './monitor/MonitorTextInlineEditor.js';
import {
  consumeInspectorTabRequest,
  InspectorPanel,
  type InspectorSpeedChange,
  type InspectorTabRequest,
} from './InspectorPanel.js';
import { ProjectWaveform } from './LibraryWaveform.js';
import { MotionPanel } from './MotionPanel.js';
import { CameraPanel } from './CameraPanel.js';
import { JobsPanel } from './JobsPanel.js';
import {
  ASSET_LIBRARY_CHANGED_EVENT,
  STOCK_PROVIDERS_CHANGED_EVENT,
  AssetLibraryPanel,
} from './AssetLibraryPanel.js';
import {
  BrowserControlPlaneRequestError,
  type BrowserAsset,
  type BrowserJob,
} from './control-plane-client.js';
import { ProjectDocumentAutosync } from './project-document-autosync.js';
import { createStorageFlushNotifier, type StorageFlushNotifier } from './storage-flush.js';
import type {
  PackageSummary,
  PendingPackageImport,
  PackageStartupStore,
  PackageRecoveryIssue,
} from './native-folder-package-import-client.js';
import {
  assertFolderImportAttachable,
  importDroppedMediaFiles,
  importMediaFile,
  tryImportFolderMediaFile,
  describeMedia,
  type FolderDroppedReceipt,
  type FolderMediaImportTarget,
} from './media-import.js';
import {
  applyLiveTimelineMediaPlacement,
  commitLiveProjectAudioState,
  createFolderPublicationPersister,
  createImportProgressCoordinator,
  createLibraryFolderPlacementController,
  createLibraryPlacementFolderAuthority,
  createPendingImportCleanupRegistry,
  importLibraryFolderAssetToProject,
  importOwnedLibraryFiles as runOwnedLibraryImport,
  importUnboundAdditionalOriginalToProject,
  isPlaceableCatalogBrowserAsset,
  LIBRARY_CATALOG_ASSET_ID_PATTERN,
  retainedFolderPublicationKey,
  writeFolderPublicationToLedger,
  type LibraryFolderPlacementController,
  type LibraryPlacementFence,
  type LibraryPlacementResolution,
  type LibraryPlacementSurfaceGuard,
  type PendingImportCleanupRegistry,
  type RetainedFolderPublication,
} from './owned-library-import.js';
import { AudioPanel, type AudioEnhanceScopeOption } from './AudioPanel.js';
import { EffectsPanel } from './EffectsPanel.js';
const LazyColorPanel = lazy(() =>
  import('./ColorPanel.js').then((module) => ({ default: module.ColorPanel })),
);
import { EnhanceLooksHost } from './EnhanceLooksHost.js';
import {
  buildGradeForLookAssignment,
  buildGradeForLookBypassToggle,
} from './enhance-looks-grade.js';
import { TransitionsPanel } from './TransitionsPanel.js';

const LazyAudioEnhancementPanel = lazy(() =>
  import('./AudioEnhancementPanel.js').then((module) => ({
    default: module.AudioEnhancementPanel,
  })),
);
import {
  clearImageMatte,
  readClipMediaKindMap,
  readImageMatteMap,
  resolveObjectIdForSelection,
  writeImageMatte,
} from './sticker-bindings.js';
import {
  readMaskSettings,
  readVideoMaskSourceMap,
  writeMaskSettings,
  writeVideoMaskSource,
  type MaskSettings,
  type MaskTarget,
} from './masking.js';
import { importMaskResult } from './mask-result-import.js';
import { writeUpscaleSettings, type UpscaleSettings, type UpscaleTarget } from './upscaling.js';
import { isSingleVideoClipSelected } from './effects-apply-state.js';
import {
  openOpfsOriginalAssetCache,
  sha256Hex as hashOriginalBlob,
} from './opfs-original-asset-cache.js';
import {
  listSpeechLibraryReferences,
  importSpeechLibraryReference,
  loadSpeechLibraryReference,
  storeMaterializedSpeechReference,
  cacheSpeechLibraryReference,
  type SpeechLibraryReference,
} from './speech-library-reference.js';
import { useSpeechReferenceScope } from './speech-reference-scope.js';
import {
  ensureClipAudio,
  loadAudioState,
  loadAudioStateFromProject,
  withProjectAudio,
} from './audio-session.js';
import {
  AUDIO_LANE_MAX_VOICE_BYTES,
  AudioLaneMonitor,
  type AudioLaneMonitorInput,
} from './audio-lane-monitor.js';
import {
  audioOnlyPlacements,
  audioOnlySegment,
  silentTrackPlaybackEnd,
} from './audio-only-playback.js';
import {
  connectPreviewMixSource,
  createPreviewMixBus,
  createPreviewStereoMeteredOutput,
  type PreviewStereoMeterTap,
} from './preview-mix-bus.js';
import { normalizeCreateToolId } from './create-routing.js';
import { PreviewMasterLimiter, type PreviewLimiterStatus } from './preview-master-limiter.js';
import masterLimiterWorkletUrl from '../../../packages/audio-core/src/master-limiter-worklet.ts?worker&url';
import {
  clipAudioAudibleBySolo,
  hasEligibleAudioClipSolo,
  isAuthoredVideoCurveAudioCandidate,
} from './audio-solo-eligibility.js';
import { createExportOccurrenceAudioBindings } from './export-occurrence-audio.js';
import type { AudioState } from '@joy-media/commands';
import { renderOfflineAudio } from '@joy-media/audio-core/offline';
import {
  exportAudioMixStartUs,
  exportBusEffects,
  sliceExportAudioRange,
} from './export-audio-range.js';
import { preflightExportPcm } from './export-pcm-budget.js';
import {
  AgentPanel,
  type ActiveAgentConnectionRoute,
  type AgentPanelCommand,
  type AgentPanelCommandType,
  type AgentPanelNativeApproval,
} from './AgentPanel.js';
import {
  useJoyCodeAttachmentChips,
  type JoyCodeAttachmentChips,
  type JoyCodeAttachmentOwner,
} from './joy-code-attachment-chips.js';
import { loadJoyCodeLocalSessionProject } from './joy-code-session-project.js';
import type { JoyCode3DRenderAsset } from './JoyCode3DViewer.js';
import { Scene3DPanel } from './Scene3DPanel.js';
import { Scene3DWorkspaceProvider } from './scene3d-workspace.js';
import type { JoyAgentSettingsTab } from './JoyAgentSettingsDialog.js';
import { SettingsLoadBoundary } from './SettingsLoadBoundary.js';
import { ModelDrawer } from './ModelDrawer.js';
import type { AgentReasoningEffort } from '@joy-media/provider-sdk';
import {
  isDesktopHost,
  hasDesktopStockBridge,
  hasDesktopAssetLibraryQueryBridge,
  getDesktopAssetLibraryEntry,
  queryDesktopAssetLibrary,
  stageDesktopPersonalGenerationFrame,
  storeDesktopSpeechReference,
  listDesktopAgentSlots,
  saveDesktopAgentSlot,
  listDesktopProviderProfiles,
  getDesktopLocalBridges,
  isDesktopWindowMaximized,
  minimizeDesktopWindow,
  toggleMaximizeDesktopWindow,
  toggleFullscreenDesktopWindow,
  closeDesktopWindow,
  type DesktopAgentSlot,
} from './desktop-client.js';
import { DesktopProjectOpenGate, type DesktopProjectSaveStatus } from './desktop-project-open.js';
import { subscribeLiveProjectHeadUpdates } from './joy-agent/live-head-refresh.js';
import { EditPlanStatus, runApplyCliEditPlan } from './apply-cli-edit-plan.js';
import { PairedTitleProjectAction } from './PairedTitleProjectAction.js';
import { waitForProjectContentFonts } from './font-readiness.js';
import {
  buildProjectTextFontPreloadFrame,
  renderExportFrameWithFonts,
} from './export-frame-fonts.js';
import {
  MAX_PAUSED_PREVIEW_REVISION_RETRIES,
  mediaResolverAssetsSignature,
  needsPausedPreviewVideoResync,
  resolveRetainedPreviewClipId,
  shouldRetryPausedPreviewSync,
  shouldTreatMonitorOriginalCheckFailureAsChanged,
} from './preview-video-sync.js';
import type { AdoptedNativeDraftSession } from './native-editor-draft-adoption.js';
import type { ProjectHeadClient, ProjectHeadWriteRequest } from './project-head-client.js';
import { isProjectCreationLocationToken } from './project-directory-picker.js';
import {
  FOLDER_DUPLICATE_CHANNEL,
  prepareLibraryFolderDuplicate,
  parsePendingFolderDuplicate,
  duplicateDesktopFolderProject,
  folderDuplicateFailureMessage,
  type PendingFolderDuplicate,
} from './native-folder-duplicate-client.js';
import { isTerminalJoyAgentRunState } from './joy-agent/run-events.js';
import { createJoyAgentEngineClient } from './joy-agent/engine-client.js';
import type { ByokSessionStatus } from './joy-agent/protocol.js';
import { createJoyAgentContextSnapshot } from './joy-agent/context-snapshot.js';
import { runCreativeBriefTask } from './joy-agent/entry-points.js';
import type { CreativeBriefRunOptions } from './joy-agent/entry-points.js';
import {
  assertCustomEndpointConsentHolds,
  mayRestoreProviderProfile,
} from './custom-endpoint-acknowledgement.js';
import {
  observationMetadataForAsset,
  type JoyAgentObservationAdapterFactory,
} from './joy-agent/observation-host-factory.js';
import { createJoyAgentObservationHostBridge } from './joy-agent/observation-tool-adapter.js';
import {
  createJoyAgentRunController,
  type JoyAgentRunController,
} from './joy-agent/run-controller.js';
import {
  createJoyCodeSessionCoordinator,
  type JoyCodeSessionCoordinator,
} from './joy-agent/session-coordinator.js';
import {
  createJoyCodeTelegramChannelBridge,
  type JoyCodeTelegramChannelBridge,
} from './joy-agent/channel-bridge.js';
import { acpSelectionStore } from './joy-agent/acp-selection-store.js';
import { AgentRunUsageLedger } from './joy-agent/transfer-controls.js';
import {
  createJoyAgentRunStore,
  joyAgentRunCheckpointStorageKey,
  type JoyAgentRunStore,
} from './joy-agent/run-store.js';
import { joyCodeRunConversationId } from './joy-code-run-scope.js';
import {
  loadAgentPolicy,
  saveAgentPolicy,
  type AgentPolicyPreferences,
} from './agent-policy-settings.js';
import { HistoryPanel } from './HistoryPanel.js';
import { WorkflowsPanel } from './WorkflowsPanel.js';
import { PluginsPanel } from './PluginsPanel.js';
import { TemplatesPanel } from './TemplatesPanel.js';
import { buildContentTemplateTransaction } from './content-template-transaction.js';
import { createEditorPluginHost } from './plugin-host.js';
import { guardBrowserStorage } from './app-storage-boundary.js';
import { createAgentCommandBus } from './agent-command-bus.js';
import { resumeWorkflow, runWorkflow } from './workflow-runner.js';
import {
  getControlPlaneProjectBinding,
  getOrCreateControlPlaneProjectBinding,
} from './project-control-plane.js';
import { transcribeReferenceCaption } from './local-transcription.js';
import {
  assertTranscriptTarget,
  captureTranscriptProjectState,
  captureContiguousTranscriptSource,
  createTranscriptSourceAssociation,
  placeTranscriptOnTimeline,
  prepareTranscriptInsertion,
  selectTranscriptSource,
  transcriptSourceStatus,
} from './caption-transcript-timing.js';
import { buildSpeechCaptionCues } from './speech-caption-cues.js';
import {
  buildSpeechVoicePlacement,
  withSpeechCaptionClipPlacement,
} from './speech-voice-placement.js';
import type { SpeechGenerationRequest } from './SpeechGenerationPanel.js';
import { ProjectMediaResolver, shouldRetainPreviewVideoFrame } from './project-media-resolver.js';
import { PreviewVideoOverlayPool } from './preview-video-decoder-pool.js';
import { createProjectColorLutResolver } from './project-color-luts.js';
import { createObservationCache } from './media-observation/observation-cache.js';
import { createEvidenceStore } from './media-observation/evidence-store.js';
import { ObservationWorkerClient } from './media-observation/observation-worker-client.js';
import { CORE_WORKSPACE_PANELS } from './workspace.js';
import type { WorkspacePresetId } from './panel-metadata.js';
import {
  loadEditorUiPreferences,
  saveEditorUiPreferences,
  updateEditorUiPreferences,
} from './ui-preferences.js';
import type { EditorUiPreferencesV2 } from './ui-preferences.js';
import {
  EDITOR_WORKBENCHES,
  WorkspaceSwitcher,
  type EditorWorkbench,
} from './WorkspaceSwitcher.js';
import {
  buildLinkedShotCards,
  findWorkbenchFocus,
  followWouldReplaceWorkbench,
  LinkedShotBoard,
  workbenchFocusKey,
  workbenchOwnerPanel,
  WORKBENCH_CONTENT_ROOTS,
} from './LinkedShotBoard.js';
import { StoryboardEditor } from './StoryboardEditor.js';
import { usePopup, usePopupManager, usePopupsClosedWhile } from './popup-manager.js';
import { POPUP_IDS } from './popup-ids.js';
import {
  firstRunWorkspaceLayout,
  isCompactWorkspace,
  joyCodeWidthKey,
  planWorkspaceLayout,
  persistWorkspacePresetLayout,
  resetWorkspaceStorage,
  retireUnreadableWorkspaceLayout,
  restoreWorkspaceResetSnapshot,
} from './workspace-presets.js';
import {
  dockFocusCycleDirection,
  dockLayoutForReuse,
  dockPanelMinimumWidth,
  DOCK_LAYOUT_KEY,
  DOCK_PANEL_MINIMUM_HEIGHT,
  SUPERSEDED_DOCK_LAYOUT_KEYS,
  type EditorViewMode,
  migrateLegacyDockLayout,
  nextVisibleDockPanel,
  normalizeDockLayoutConstraints,
  saveViewMode,
} from './dock-layout.js';
import { migrateAllSavedWorkspaces } from './workspace-layout-migration.js';
import {
  SHORTCUT_STORAGE_KEY,
  parseShortcutOverrides,
  resolveCustomShortcut,
  type ShortcutOverrides,
} from './custom-shortcuts.js';
import {
  COMPOUND_TIMELINE_PANEL_PREFIX,
  isCompoundTimelinePanelId,
  panelLabel,
  panelTabIconUrl,
} from './panel-tab-icons.js';
import { focusPanelEntry } from './panel-tab-keyboard.js';
import { PanelShell } from './PanelShell.js';
import {
  canUseEditorSpaceTarget,
  editorPointerSpaceButton,
  isActiveOrEventTargetEditable,
  isEditableTarget,
  actionYieldsToSelectedText,
  interactiveTargetOwnsAction,
  isInteractiveTarget,
  pageTextIsSelected,
  scopedKeyTable,
} from './keyboard-shortcuts.js';
import { pointerClickedFocusTarget } from './focus-modality.js';
import {
  createSpaceKeyHandlers,
  hasKeyModifier,
  monitorSpaceGesture,
} from './monitor/monitor-tools.js';
import { createLiveDesktopRuntimeAuthority } from './desktop-runtime-authority.js';
import {
  AspectRatioIcon,
  ChevronDownIcon,
  CloseIcon,
  CommandPaletteIcon,
  JoyCodeToggleIcon,
  DownloadIcon,
  HistoryIcon,
  ExportIcon,
  ImageIcon,
  PngMaskIcon,
  SettingsGearIcon,
  VerticalViewIcon,
  WideViewIcon,
} from './icons.js';
import {
  markCompletedExportCacheUnavailable,
  recoverInterruptedProjectExports,
  saveProjectExportHistory,
  upsertProjectEntry,
  type ExportRetryManifest,
  type ProjectExportProcessEntry,
} from './export-history.js';
import {
  confirmInternalExportCleanup,
  ExportInternalCleanupNotice,
  INTERNAL_EXPORT_CLEANUP_WARNING,
  updateInternalExportCleanupEntry,
} from './export-internal-cleanup.js';
import {
  FinalExportVerificationGateError,
  createFinalEncodedExportExpectation,
  createFinalExportVerificationReceipt,
  isFinalExportVerificationGateError,
} from './export-final-verification.js';
import type {
  FinalEncodedExportVerificationResult,
  FinalEncodedExportVerifier,
} from './media-observation/render-verification.js';
import { openOpfsExportCache } from './opfs-export-cache.js';
import { sha256OfBlob } from './blob-sha256.js';
import type { ExportFrameSource } from './export-frame-source.js';
import {
  EXPORT_AUDIO_DECODE_TIMEOUT_MS,
  EXPORT_PRELOAD_TIMEOUT_MS,
  createExportClipSourcePreflight,
  formatExportClipAssetFailure,
  loadDetachedVideo,
  preflightExportOccurrenceSources,
  runExportPreloadStage,
  seekDetachedVideo as seekExportDetachedVideo,
  type ExportPreloadStage,
} from './export-preload.js';
import { ProjectOperationLedger } from './project-operation-ledger.js';
import {
  createExportAudioBuffer,
  prepareExportAudioChannels,
  selectExportAudioClips,
  silentExportAudioChannels,
  remappedAudioOutputFrames,
} from './export-audio.js';
import {
  PlaybackOperationGate,
  playMediaWhenCurrent,
  shouldAdvanceReadyMediaAtEof,
  type LivePlaybackMode,
  livePlaybackMode,
} from './playback-operation.js';
import { resolveOptionalPlaybackSource } from './optional-playback-source.js';
import { PreviewOriginalLeases } from './preview-original-leases.js';
import {
  forgetPreviewMediaPresentation,
  seekAndWaitForPreviewMediaFrame,
  seekPreviewMedia as seekDetachedVideo,
} from './preview-media-seek.js';
import { timelineEffectiveDurationUs } from './timeline-layout.js';
import { prepareInspectorCurve, restoreInspectorConstant } from './inspector-speed-curve.js';
import { savedWaveformSourceTime } from './saved-waveform-progress.js';
import { replaceSavedCurveSource } from './replace-saved-curve-source.js';
import {
  continuousNonVideoSegment,
  flattenRootTimelineVideoClips,
  isPlayablePreviewVideo,
  playbackNextForProject,
  playbackStartForProject,
  programPlaybackEndUs,
  rootTimelineVideoClipById,
  UNSUPPORTED_PLAYBACK_MESSAGE,
  UnsupportedClippedTimeRemapError,
  type RootTimelineVideoClip,
} from './timeline-nested-playback.js';
import {
  timelineCompositionView,
  preferredInstanceVideoClip,
  timelineViewLocalTime,
  timelineViewRootTime,
  timelineViewPlayableLocalTime,
  timelineViewContainsNavigationTime,
  timelineViewPlayableClipSeek,
} from './timeline-composition-view.js';
import './app.css';
import 'dockview/dist/styles/dockview.css';
import { JOY_COLORS } from './theme.js';
import { JOY_MEDIA_NAME } from './product-identity.js';
import { compareVideoClipTrackOrder, videoClipSpecAt } from './video-clip-spec.js';
import {
  buildTreatmentLayerInsertion,
  type TreatmentLayerEffectSeed,
  type TreatmentLayerKind,
} from './adjustment-layer.js';
import { buildCaptionLayerInsertion, createCaptionLayerToken } from './caption-layer.js';
import { claimThreeDRenderMemory, writeThreeDRenderOriginal } from './three-d-render-layer.js';
import { FeatureHub } from './FeatureHub.js';
import {
  AgentPresenceProvider,
  PanelIdentityContext,
  createAgentPresenceStore,
  agentTargetIdentity,
  type JoyAgentTarget,
} from './agent-presence.js';
import { semanticSurfaceSpec } from './agent-surface-specs.js';
import type { JoyAgentRunTargetSurface } from './joy-agent/run-events.js';

const LazyAgentPresenceOverlay = lazy(() =>
  import('./AgentPresenceOverlay.js').then((module) => ({
    default: module.AgentPresenceOverlay,
  })),
);
import { AgentPreviewProvider, useAgentPreviewSnapshot } from './agent-preview-store.js';
import { normalizeEnhanceToolId, type FeatureToolId } from './feature-architecture.js';
import {
  captureDestinationRequest,
  destinationEntryForTarget,
  destinationInputOwnsFocus,
  resolveDestination,
  type DestinationContext,
  type DestinationRequest,
} from './destination-routing.js';
import { TimelineSurfaceAnchors } from './timeline-surface-anchors.js';
import {
  isAdjustmentTargetKind,
  isControlTimelineElement,
  readEffectLayerTargetMap,
  readTimelineElementKindMap,
  timelineElementKindForClip,
  withEffectLayerTarget,
} from './timeline-element-kind.js';
import { reconcileTimelineSelection } from './timeline-selection.js';
import {
  recordPreviewResourceCreated,
  recordPreviewResourceReleased,
} from './preview-resource-audit.js';
import {
  activeTransitionAt,
  applyClipGradesToTransitionBitmaps,
  findVideoClipById,
  renderFrameOptions,
  transitionClipTimes,
  resolvePreviewTransition,
} from './preview-frame-helpers.js';
import {
  appAgentPreviewStore,
  mediaControlPlaneClient,
  stickerImageCache,
} from './editor-runtime-singletons.js';
import { prepareExportStickerImageCache, type StickerImageCache } from './sticker-image-cache.js';
import { MonitorPanel } from './monitor/index.js';
import { useMonitorTransportControls } from './monitor/useMonitorTransportControls.js';
import { monitorFps, monitorFrameRate } from './monitor/monitor-timecode.js';
import { MONITOR_FULLSCREEN_EVENT } from './monitor/monitor-transport-model.js';
import {
  exportHasVisibleOverlays,
  exportVisibleObjectsAt,
  exportLacksVisualSource,
  filterMissingExportOccurrences,
  missingExportOccurrenceKeys,
  missingExportVisualClipIds,
  missingExportClips,
  transitionsWithoutMissingClips,
  type MissingExportClip,
} from './export-missing-media.js';
import { ExportDialog } from './ExportDialog.js';
import { MissingExportDialog } from './MissingExportDialog.js';
import { createDesktopGenerationHost } from './joy-agent/desktop-generation-host.js';
import { createDesktopStockHost, type VerifiedStockAsset } from './joy-agent/desktop-stock-host.js';

const originalAssetCachePromise = openOpfsOriginalAssetCache();
// One missing-media host per editor session, so the panel's list and operations share state.
const missingMediaHosts = new WeakMap<EditorSession, MissingMediaHost>();
interface SelectionExportBatch {
  readonly owner: MarkedExportOwner;
  readonly ranges: readonly StudioMarkedRange[];
  readonly signal: AbortSignal;
  readonly controller: AbortController;
  readonly preset: ExportPresetId;
  readonly codec: 'h264' | 'hevc' | 'vp9';
  readonly normalize: boolean;
  readonly rateChoice: 'preset' | 'project' | 'ntsc';
  readonly filenameStem?: string;
  readonly id: string;
  readonly entryIds: string[];
  index: number;
  running: boolean;
}
// The sample media copy of each sample session (T-R01); the missing-media list waits for it briefly.
const sampleMediaCopies = new WeakMap<EditorSession, Promise<unknown>>();
// The media resolver of each session's workspace, whose claims the missing-media list checks.
const missingMediaResolvers = new WeakMap<EditorSession, ProjectMediaResolver>();
const missingMediaInvalidators = new WeakMap<EditorSession, () => void>();
type NativeRelink = (
  entry: MissingMediaEntry,
  file: Blob,
  stillWanted: () => boolean,
) => Promise<ReplacementVerdict>;
const missingMediaNativeRelinks = new WeakMap<EditorSession, NativeRelink>();
const noPublishedAction = () => {};
function missingMediaHostFor(session: EditorSession): MissingMediaHost {
  let host = missingMediaHosts.get(session);
  if (host === undefined) {
    host = createMissingMediaHost(
      session,
      () => originalAssetCachePromise,
      sampleMediaCopies.get(session),
      {
        // One bounded read of the catalog the session's resolver checks, per list, so the list shows
        // exactly what the resolver will not serve. No published resolver: only the records apply.
        catalogSnapshot: async () => missingMediaResolvers.get(session)?.catalogClaims(),
        onExactRelink: () => missingMediaInvalidators.get(session)?.(),
        restoreNative: (entry, file, stillWanted) =>
          missingMediaNativeRelinks.get(session)?.(entry, file, stillWanted) ??
          Promise.resolve({ ok: true }),
      },
    );
    missingMediaHosts.set(session, host);
  }
  return host;
}
const exportCachePromise = openOpfsExportCache();
void import('./offline-mp4-export.js')
  .then(({ removeStaleOpfsExportStages }) => removeStaleOpfsExportStages())
  .catch(() => undefined);
/**
 * WP-11.2: resolves a timeline clip's assetId to a real, browser-fetchable
 * URL for HTMLVideoElement decode. The reference intro/product/outro clips
 * each have a committed 30 s H.264/AAC fixture under `public/media/reference`.
 */
function activeVideoClipsAt(
  project: SpikeProject,
  playheadUs: number,
  creative?: JoyProjectV1,
): readonly RootTimelineVideoClip[] {
  const elementKinds = creative === undefined ? {} : readTimelineElementKindMap(creative);
  return flattenRootTimelineVideoClips(project, 'visual', creative)
    .filter(
      (clip) =>
        isPlayablePreviewVideo(clip, elementKinds, creative?.assets) &&
        playheadUs >= clip.startUs &&
        playheadUs < clip.startUs + clip.durationUs,
    )
    .sort((left, right) => {
      const leftKind = timelineElementKindForClip(left, elementKinds);
      const rightKind = timelineElementKindForClip(right, elementKinds);
      const leftPriority = leftKind === 'video' ? 0 : 1;
      const rightPriority = rightKind === 'video' ? 0 : 1;
      return leftPriority - rightPriority || compareVideoClipTrackOrder(project, left, right);
    });
}

function activeVideoClipAt(
  project: SpikeProject,
  playheadUs: number,
  preferredClipIds: readonly string[] = [],
  creative?: JoyProjectV1,
  instancePath: readonly string[] = [],
) {
  const elementKinds = creative === undefined ? {} : readTimelineElementKindMap(creative);
  const active = flattenRootTimelineVideoClips(project, 'visual', creative)
    .filter(
      (clip) =>
        isPlayablePreviewVideo(clip, elementKinds, creative?.assets) &&
        playheadUs >= clip.startUs &&
        playheadUs < clip.startUs + clip.durationUs,
    )
    .sort((left, right) => {
      const leftKind = timelineElementKindForClip(left, elementKinds);
      const rightKind = timelineElementKindForClip(right, elementKinds);
      const leftPriority = leftKind === 'video' ? 0 : 1;
      const rightPriority = rightKind === 'video' ? 0 : 1;
      return leftPriority - rightPriority || compareVideoClipTrackOrder(project, right, left);
    });
  return preferredInstanceVideoClip(active, preferredClipIds, instancePath);
}

function playbackAssetId(project: JoyProjectV1, clip: VideoClip): string {
  return readVideoMaskSourceMap(project)[clip.id] ?? clip.assetId;
}

/** Source media time → composition playhead (freeze holds last mapped start). */
function playheadForSourceTime(
  clip: VideoClip,
  sourceTimeUs: number,
  freezePlayheadUs: number,
): number {
  const rate = normalizePlaybackRate(clip.playbackRate);
  if (rate === 0) return freezePlayheadUs;
  const direction = clip.reversed === true ? -1 : 1;
  return clip.startUs + ((sourceTimeUs - clip.sourceInUs) * direction) / rate;
}

async function decodeStillFrame(sourceUrl: string): Promise<ImageDataLike> {
  const response = await fetch(sourceUrl);
  if (!response.ok) throw new Error(`Unable to fetch export image ${sourceUrl}`);
  const bitmap = await createImageBitmap(await response.blob());
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d');
    if (context === null) throw new Error('2D canvas is unavailable for image export');
    context.drawImage(bitmap, 0, 0);
    return context.getImageData(0, 0, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
}

interface ProjectJoyAgentRunLifecycle {
  readonly projectId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly controller: JoyAgentRunController;
  readonly store: JoyAgentRunStore;
}

function createProjectJoyAgentRunLifecycle(
  storage: GuardedBrowserStorage,
  projectId: string,
  sessionId: string,
): ProjectJoyAgentRunLifecycle {
  const conversationId = joyCodeRunConversationId(sessionId);
  const controller = createJoyAgentRunController({
    projectId,
    conversationId,
    eventVersion: 2,
  });
  const store = createJoyAgentRunStore();
  try {
    const serialized = storage.getItem(joyAgentRunCheckpointStorageKey(projectId, conversationId));
    if (serialized !== null) {
      const checkpoint = store.import(serialized);
      if (
        checkpoint?.snapshot.projectId === projectId &&
        checkpoint.snapshot.conversationId === conversationId
      )
        controller.restore(checkpoint.snapshot, new Date().toISOString());
    }
  } catch {
    // Lifecycle recovery is optional evidence. A malformed or unavailable
    // browser cache must never prevent this project's editor from opening.
  }
  return { projectId, sessionId, conversationId, controller, store };
}

const PENDING_FOLDER_CREATE_KEY = 'joy-media.pending-folder-create.v1';
const FOLDER_CREATE_POLICY = 'desktop-editor-folder-create-v1';
const FOLDER_CREATE_OPERATION = 'desktop-editor-new-project-v1';

interface PendingNewFolderCreate {
  readonly version: 1;
  readonly title: string;
  readonly request: ProjectHeadWriteRequest;
  readonly locationToken?: string;
}

type PendingFolderCreate = PendingNewFolderCreate | PendingFolderDuplicate;

function validFolderCreateTitle(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 255 ||
    value.trim() !== value
  )
    return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32) return false;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

/** Never replace an unreadable or uncertain creation with a new identity. */
function readPendingFolderCreate(raw: string): PendingFolderCreate | undefined {
  try {
    if (new TextEncoder().encode(raw).byteLength > 256 * 1024) return undefined;
    const parsed: unknown = JSON.parse(raw);
    const duplicate = parsePendingFolderDuplicate(parsed);
    if (duplicate !== undefined) return duplicate;
    const value = parsed as PendingNewFolderCreate;
    if (
      value?.version !== 1 ||
      !validFolderCreateTitle(value.title) ||
      !isProjectHeadProjectId(value.request?.projectId)
    )
      return undefined;
    const request = parseStoredProjectHeadWriteRequest(
      JSON.stringify(value.request),
      value.request.projectId,
    );
    if (
      request === undefined ||
      request.expectedRevision !== null ||
      request.policyDigest !== FOLDER_CREATE_POLICY ||
      request.operationDigest !== FOLDER_CREATE_OPERATION ||
      request.bundle.timeline.id !== request.projectId ||
      request.bundle.visual.id !== request.projectId ||
      request.bundle.lookInstances.id !== request.projectId ||
      request.bundle.visual.title !== value.title ||
      Object.keys(value).sort().join(',') !==
        (Object.hasOwn(value, 'locationToken')
          ? 'locationToken,request,title,version'
          : 'request,title,version') ||
      (Object.hasOwn(value, 'locationToken') &&
        !isProjectCreationLocationToken(value.locationToken)) ||
      Object.keys(request).sort().join(',') !==
        'bundle,expectedRevision,operationDigest,policyDigest,projectId,requestKey,version'
    )
      return undefined;
    return {
      version: 1,
      title: value.title,
      request,
      ...(value.locationToken === undefined ? {} : { locationToken: value.locationToken }),
    };
  } catch {
    return undefined;
  }
}

/** A pending creation cannot be opened through a different authority path.
 * Read live guarded storage, not a render's pending-state snapshot.
 * An unreadable record has no trustworthy identity, so fail closed until recovery. */
function pendingFolderCreateBlocksOpen(
  storage: Pick<Storage, 'getItem'>,
  projectId: string,
): boolean {
  const raw = storage.getItem(PENDING_FOLDER_CREATE_KEY);
  if (raw === null) return false;
  const pending = readPendingFolderCreate(raw);
  return pending === undefined || pending.request.projectId === projectId;
}

const PENDING_FOLDER_OPEN_MESSAGE =
  'Reconcile the pending project creation before opening this project.';

function canonicalFolderCreateJson(value: unknown): string {
  const ordered = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(ordered);
    if (item !== null && typeof item === 'object')
      return Object.fromEntries(
        Object.entries(item)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, ordered(v)]),
      );
    return item;
  };
  return JSON.stringify(ordered(value));
}

const loadNativePackageClient = () => import('./native-folder-package-import-client.js');
const supportsNativePackageImport = (bridge: typeof window.joyDesktop) =>
  bridge?.channels?.includes('desktop.media.project.folder.package-import') === true;

type NativePackageState =
  | { readonly kind: 'checking' }
  | { readonly kind: 'unavailable' }
  | {
      readonly kind: 'ready';
      readonly pending?: PendingPackageImport | undefined;
      readonly recovery?: readonly PackageRecoveryIssue[];
    };

function NativePackageApprovalDialog({
  summary,
  recovery,
  decide,
}: {
  readonly summary: PackageSummary;
  readonly recovery: boolean;
  readonly decide: (approved: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => {
      if (element.open) element.close();
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-label={recovery ? 'Recover project package import' : 'Import project package'}
      onCancel={(event) => {
        event.preventDefault();
        decide(false);
      }}
      className="native-package-dialog"
    >
      <div className="native-package-dialog-head">
        <span className="native-package-dialog-icon" aria-hidden="true">
          {recovery ? <HistoryIcon /> : <DownloadIcon />}
        </span>
        <h2>{recovery ? 'Recover project package import' : 'Import project package'}</h2>
      </div>
      <p dir="auto">{summary.title}</p>
      <p>
        {summary.media.embedded} embedded media, {summary.media.missing} missing media;{' '}
        {summary.media.verifiedBytes.toLocaleString()} verified bytes.
      </p>
      <p>
        {summary.documents.compositions} compositions, {summary.documents.assets} assets,{' '}
        {summary.documents.lookInstances} Look instances.
        {summary.documents.graph ? ' Workflow graph included.' : ''}
        {summary.documents.artifacts ? ' Creative artifacts included.' : ''}
      </p>
      <p>
        {recovery
          ? 'Continue the exact saved import request. No second project identity will be allocated.'
          : 'Create an independent project folder with the verified originals?'}
      </p>
      <div className="native-package-dialog-actions">
        <button type="button" autoFocus onClick={() => decide(false)}>
          Cancel
        </button>
        <button type="button" onClick={() => decide(true)}>
          {recovery ? 'Recover exact import' : 'Import verified package'}
        </button>
      </div>
    </dialog>
  );
}

export function App({ writer }: { readonly writer: ProjectWriterHandle }) {
  // The provider connection belongs to the app. Each workspace owns its own runs.
  const joyAgentEngineClientRef = useRef<ReturnType<typeof createJoyAgentEngineClient> | null>(
    null,
  );
  if (joyAgentEngineClientRef.current === null)
    joyAgentEngineClientRef.current = createJoyAgentEngineClient();
  useEffect(() => () => joyAgentEngineClientRef.current?.dispose(), []);
  const [agentConnectionStatus, setAgentConnectionStatus] = useState<ByokSessionStatus | undefined>(
    () => joyAgentEngineClientRef.current?.getStatus(),
  );
  const refreshWorkhorseSlotFromDesktop = useCallback(async (): Promise<void> => {
    if (!isDesktopHost()) return;
    try {
      const profiles = await listDesktopProviderProfiles();
      if (profiles.length === 0) return;
      // Only an active profile whose key is confirmed restores. A legacy, unreadable or unbound one never
      // connects (PLAN-V4 §9a, §6c).
      const usable = profiles.filter((p) => {
        const state = (p as { readonly state?: string }).state;
        return (state === undefined || state === 'active') && p.bound !== false;
      });
      // The agent restores its Workhorse slot and nothing else. No provider is preferred by default (D17).
      const workhorse = await listDesktopAgentSlots()
        .then((slots) => slots.find((slot) => slot.id === 'workhorse'))
        .catch(() => undefined);
      if (
        workhorse === undefined ||
        !workhorse.ready ||
        workhorse.profileId === null ||
        workhorse.model === null
      ) {
        return;
      }
      const profile = usable.find((p) => p.id === workhorse.profileId);
      if (!profile) return;
      const provider = sessionProviderFor(profile.provider);
      if (provider === undefined) return;
      if (
        !mayRestoreProviderProfile({
          provider: profile.provider,
          baseUrl: profile.baseUrl,
          profileId: profile.id,
        })
      ) {
        console.info(
          'Custom provider restoration awaits endpoint acknowledgement in this session.',
        );
        return;
      }
      const client = joyAgentEngineClientRef.current;
      if (!client) return;
      let strataMeta:
        | {
            readonly contextLength?: number | undefined;
            readonly maxOutputTokens?: number | undefined;
          }
        | undefined;
      if (profile.provider === 'strata') {
        const bridges = await getDesktopLocalBridges().catch(() => undefined);
        strataMeta = bridges?.config.strata.detectedMeta;
      }
      // Consent is re-checked right before the session is configured. The key is never read here:
      // the main process holds it and the calls go through the broker.
      if (profile.provider !== 'strata') {
        assertCustomEndpointConsentHolds(profile.provider, profile.baseUrl, profile.id);
      }
      const status = await client.configure({
        provider,
        ...(isJoyAgentProviderId(profile.provider) ? { providerId: profile.provider } : {}),
        baseUrl: profile.baseUrl,
        modelId: workhorse.model,
        profileId: profile.id,
        slot: workhorse.id,
        ...(strataMeta?.contextLength !== undefined
          ? { contextLength: strataMeta.contextLength }
          : {}),
        ...(strataMeta?.maxOutputTokens !== undefined
          ? { maxOutputTokens: strataMeta.maxOutputTokens }
          : {}),
      });
      setAgentConnectionStatus(status);
    } catch (err) {
      console.warn('Failed to restore desktop provider session:', err);
    }
  }, []);
  useEffect(() => {
    if (!isDesktopHost()) return;
    if (agentConnectionStatus !== undefined) return;
    void refreshWorkhorseSlotFromDesktop();
  }, [agentConnectionStatus, refreshWorkhorseSlotFromDesktop]);
  const getActiveAgentProfileId = useCallback(
    () => joyAgentEngineClientRef.current?.getConfiguredProfileId?.(),
    [],
  );
  const { route: activeAgentRoute, refresh: refreshAgentRoute } = useDesktopAgentRoute({
    enabled: isDesktopHost(),
    status: agentConnectionStatus,
    getProfileId: getActiveAgentProfileId,
    listProfiles: listDesktopProviderProfiles,
  });
  const joyCodeAttachmentChips = useJoyCodeAttachmentChips();
  const joyCodeLastSessionByProject = useRef(new Map<string, string>());
  // The root gate grants this capability before App mounts. Never hand raw
  // localStorage to a project service: after the origin lock is released the
  // wrapper rejects any attempted durable write.
  // The notifier is one per App mount rather than per writer: a pending flush concerns the desktop's
  // DOM storage, which a writer change does not invalidate. It is created in an effect so its timer
  // is started and disposed with the mount, and StrictMode's remount creates a fresh one.
  const storageFlushRef = useRef<StorageFlushNotifier | undefined>(undefined);
  const storage = useMemo(() => guardBrowserStorage(writer, storageFlushRef), [writer]);
  const [pendingFolderCreateRaw, setPendingFolderCreateRaw] = useState<string | null>(() =>
    storage.getItem(PENDING_FOLDER_CREATE_KEY),
  );
  const [folderCreateNotice, setFolderCreateNotice] = useState<string>();
  const nativePackageStore = useMemo<PackageStartupStore>(
    () => ({
      async read() {
        const { IndexedDbPackagePendingStore } = await loadNativePackageClient();
        return new IndexedDbPackagePendingStore().read();
      },
      async readCompleted() {
        const { IndexedDbPackagePendingStore } = await loadNativePackageClient();
        return new IndexedDbPackagePendingStore().readCompleted();
      },
      async compareAndSet(...args) {
        const { IndexedDbPackagePendingStore } = await loadNativePackageClient();
        return new IndexedDbPackagePendingStore().compareAndSet(...args);
      },
    }),
    [],
  );
  // Check the packaged origin even if a downgrade removed the capability.
  const nativePackageCheck =
    supportsNativePackageImport(window.joyDesktop) || window.location.protocol === 'joy-media-app:';
  const [nativePackageState, setNativePackageState] = useState<NativePackageState>(() =>
    nativePackageCheck ? { kind: 'checking' } : { kind: 'ready' },
  );
  const nativePackageStateRef = useRef(nativePackageState);
  const publishNativePackageState = useCallback((state: NativePackageState) => {
    nativePackageStateRef.current = state;
    setNativePackageState(state);
  }, []);
  const nativePackageOwner = useRef<symbol | undefined>(undefined);
  const nativeCatalogGuard = useRef<(() => void) | undefined>(undefined);
  const nativePackageBusyRef = useRef(false);
  const [nativePackageBusy, setNativePackageBusy] = useState(false);
  const [nativePackageMessage, setNativePackageMessage] = useState<string>();
  const [nativePackageRecoveryAttempt, setNativePackageRecoveryAttempt] = useState(0);
  type Approval = { summary: PackageSummary; recovery: boolean; settle: (value: boolean) => void };
  const nativePackageApprovalRef = useRef<Approval | undefined>(undefined);
  const [nativePackageApproval, setNativePackageApproval] = useState<Approval>();
  const decideNativePackage = useCallback((approved: boolean) => {
    const request = nativePackageApprovalRef.current;
    nativePackageApprovalRef.current = undefined;
    setNativePackageApproval(undefined);
    request?.settle(approved);
  }, []);
  const packageBlocksOpen = useCallback((id: string) => {
    const state = nativePackageStateRef.current;
    return (
      state.kind !== 'ready' ||
      nativePackageBusyRef.current ||
      state.pending?.summary.projectId === id ||
      state.recovery?.some((issue) => issue.projectId === id) === true
    );
  }, []);
  const assertPackageAllocationAvailable = useCallback(() => {
    const state = nativePackageStateRef.current;
    if (
      state.kind !== 'ready' ||
      state.pending !== undefined ||
      (state.recovery?.length ?? 0) > 0 ||
      nativePackageBusyRef.current
    )
      throw new Error(
        'Reconcile the pending project package import before starting another project.',
      );
    if (nativePackageCheck) {
      const check = nativeCatalogGuard.current;
      if (!check) throw new Error('Project catalog recovery is not ready.');
      check();
    }
  }, [nativePackageCheck]);
  const [folderCreateBusy, setFolderCreateBusy] = useState(false);
  const folderCreateInFlight = useRef(false);
  const folderCreateOwner = useRef(false);
  useLayoutEffect(() => {
    folderCreateOwner.current = true;
    return () => {
      folderCreateOwner.current = false;
    };
  }, [storage, writer]);
  const createDesktopProjectLifecycle = useMemo(() => {
    const bridge = window.joyDesktop;
    if (
      !bridge?.channels?.includes('desktop.media.project.head.get') ||
      !bridge.channels.includes('desktop.media.project.head.put')
    )
      return undefined;
    let client: ProjectHeadClient | undefined;
    return async (id: string) => {
      const [native, lifecycle] = await Promise.all([
        import('./project-head-client.js'),
        import('./project-head-lifecycle.js'),
      ]);
      // A legacy catalog ID outside the native domain cannot name a native head.
      if (!native.isProjectHeadProjectId(id)) return undefined;
      client ??= new native.ProjectHeadClient({
        transport: native.createDesktopProjectHeadTransport(bridge),
        store: new native.IndexedDbPendingProjectHeadStore(),
      });
      return new lifecycle.ProjectHeadLifecycle({
        client,
        storage,
        policyDigest: 'desktop-editor-authority-v1',
        operationDigest: 'desktop-editor-snapshot-v1',
        canPromoteLegacy: async (entry, bundle) => {
          const requireReadable = { requireReadable: true };
          const binding = getControlPlaneProjectBinding(
            storage,
            entry.visualProjectId,
            'local',
            requireReadable,
          );
          if (binding === undefined) {
            // These older bindings require the legacy recovery route to resolve ownership.
            return (
              getControlPlaneProjectBinding(
                storage,
                entry.visualProjectId,
                'legacy',
                requireReadable,
              ) === undefined
            );
          }
          try {
            const previous = await mediaControlPlaneClient.projectDocument(
              binding.controlPlaneProjectId,
            );
            if (previous === undefined) return binding.documentRevisionId === undefined;
            return (
              previous.projectId === binding.controlPlaneProjectId &&
              JSON.stringify(previous.document) === JSON.stringify(bundle.visual) &&
              (previous.lookInstances === undefined ||
                JSON.stringify(previous.lookInstances) === JSON.stringify(bundle.lookInstances))
            );
          } catch (error) {
            return (
              binding.documentRevisionId === undefined &&
              error instanceof BrowserControlPlaneRequestError &&
              error.code === 'PROJECT_DOCUMENT_NOT_FOUND'
            );
          }
        },
      });
    };
  }, [storage]);
  useEffect(() => {
    const flush = createStorageFlushNotifier(window.joyDesktop);
    storageFlushRef.current = flush;
    // Best effort: sends the pending write while the page is still alive, so a close within the
    // debounce window does not lose it. Without the desktop bridge this does nothing.
    const flushOnPageHide = (): void => flush.flushNow();
    window.addEventListener('pagehide', flushOnPageHide);
    return () => {
      window.removeEventListener('pagehide', flushOnPageHide);
      storageFlushRef.current = undefined;
      flush.dispose();
    };
  }, []);
  const [projectPackageNotice, setProjectPackageNotice] = useState<
    { readonly message: string } | undefined
  >(undefined);
  const acknowledgeProjectPackageNotice = useCallback((notice: { readonly message: string }) => {
    setProjectPackageNotice((current) => (current === notice ? undefined : current));
  }, []);
  // The active workspace supplies a synchronous guard, including for async
  // imports whose user gesture occurred before a Monitor draft existed.
  const workspaceNavigationGuard = useRef<(() => boolean) | undefined>(undefined);
  const protectWorkspaceNavigation = useCallback(
    () => workspaceNavigationGuard.current?.() === true,
    [],
  );
  const [pendingImportCleanupRegistry] = useState(() => createPendingImportCleanupRegistry());
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() => {
    const id = loadActiveProjectId(storage);
    if (id === null) return null;
    if (pendingFolderCreateBlocksOpen(storage, id)) {
      clearActiveProjectId(storage);
      return null;
    }
    if (getCatalogProject(storage, id)?.trashedAt !== undefined) {
      clearActiveProjectId(storage);
      return null;
    }
    if (getCatalogProject(storage, id) === undefined) {
      clearActiveProjectId(storage);
      return null;
    }
    return id;
  });
  useEffect(() => {
    if (pendingImportCleanupRegistry.size() > 0) {
      void pendingImportCleanupRegistry.retryAll().catch(() => undefined);
    }
  }, [activeProjectId, pendingImportCleanupRegistry]);
  // The durable pending record is read before any editor can open or allocate.
  useLayoutEffect(() => {
    const owner = Symbol('native-package-owner');
    nativePackageOwner.current = owner;
    nativeCatalogGuard.current = undefined;
    nativePackageBusyRef.current = false;
    setNativePackageBusy(false);
    setNativePackageApproval(undefined);
    const owned = () => nativePackageOwner.current === owner;
    if (nativePackageCheck) {
      publishNativePackageState({ kind: 'checking' });
      void nativePackageStore
        .read()
        .then(async (pending) => {
          if (!owned()) return;
          const bridge = window.joyDesktop;
          const current = () => {
            try {
              writer.assertActive();
              return owned() && window.joyDesktop === bridge;
            } catch {
              return false;
            }
          };
          const { reconcileCompletedPackageImports, assertPackageCatalogReadable } =
            await loadNativePackageClient();
          if (!current()) return;
          nativeCatalogGuard.current = () => assertPackageCatalogReadable(storage);
          const recovery = await reconcileCompletedPackageImports(nativePackageStore, pending, {
            bridge,
            storage,
            writer,
            canProceed: current,
            flush: () => storageFlushRef.current?.flushNow(),
          });
          if (!current()) return;
          const active = loadActiveProjectId(storage);
          if (
            active &&
            (pending?.summary.projectId === active ||
              recovery.some((issue) => issue.projectId === active))
          ) {
            clearActiveProjectId(storage);
            setActiveProjectId(null);
          }
          publishNativePackageState({ kind: 'ready', pending, recovery });
          setNativePackageMessage(
            recovery.length > 0
              ? 'Recover the saved import before starting another project or import.'
              : pending
                ? 'Reselect the exact original package to reconcile this import.'
                : undefined,
          );
        })
        .catch(() => {
          if (owned()) publishNativePackageState({ kind: 'unavailable' });
        });
    } else {
      publishNativePackageState({ kind: 'ready' });
    }
    return () => {
      if (owned()) {
        nativePackageOwner.current = undefined;
        nativeCatalogGuard.current = undefined;
      }
      const approval = nativePackageApprovalRef.current;
      nativePackageApprovalRef.current = undefined;
      approval?.settle(false);
    };
  }, [
    nativePackageCheck,
    nativePackageStore,
    storage,
    writer,
    publishNativePackageState,
    nativePackageRecoveryAttempt,
  ]);
  const activeEntry = useMemo(
    () => (activeProjectId === null ? undefined : getCatalogProject(storage, activeProjectId)),
    [activeProjectId, storage],
  );
  const [startupLifecycleState, setStartupLifecycleState] = useState<
    'ready' | 'checking' | 'blocked'
  >(() => {
    const bridge = window.joyDesktop;
    return activeProjectId !== null &&
      bridge?.channels?.includes('desktop.media.project.lifecycle.get') &&
      isProjectHeadProjectId(activeProjectId)
      ? 'checking'
      : 'ready';
  });

  const packageReadyForActive =
    nativePackageState.kind === 'ready' &&
    nativePackageState.pending?.summary.projectId !== activeProjectId &&
    !nativePackageState.recovery?.some((issue) => issue.projectId === activeProjectId);
  useEffect(() => {
    if (!packageReadyForActive) return;
    const bridge = window.joyDesktop;
    const projectId = activeProjectId;
    if (
      projectId === null ||
      !bridge?.channels?.includes('desktop.media.project.lifecycle.get') ||
      !isProjectHeadProjectId(projectId)
    ) {
      setStartupLifecycleState('ready');
      return;
    }
    let current = true;
    setStartupLifecycleState('checking');
    void readDesktopProjectLifecycle(bridge, projectId).then((lifecycle) => {
      if (!current) return;
      const hasNativeWitness =
        storage.getItem(`joy-media.project-head-binding.v1:${projectId}`) !== null;
      if (lifecycle.kind === 'found' && lifecycle.state === 'trashed') {
        void trashProjectLifecycle(storage, getCatalogProject(storage, projectId)!);
        clearActiveProjectId(storage);
        setActiveProjectId(null);
        setStartupLifecycleState('ready');
      } else if (
        lifecycle.kind === 'purged' ||
        lifecycle.kind === 'error' ||
        (lifecycle.kind === 'missing' && hasNativeWitness)
      ) {
        clearActiveProjectId(storage);
        setStartupLifecycleState('blocked');
      } else {
        setStartupLifecycleState('ready');
      }
    });
    return () => {
      current = false;
    };
  }, [activeProjectId, storage, packageReadyForActive]);

  const openProject = useCallback(
    async (entry: ProjectCatalogEntry) => {
      if (pendingFolderCreateBlocksOpen(storage, entry.id) || packageBlocksOpen(entry.id))
        return 'unavailable' as const;
      const bridge = window.joyDesktop;
      if (
        bridge?.channels?.includes('desktop.media.project.lifecycle.get') &&
        isProjectHeadProjectId(entry.id)
      ) {
        const native = await readDesktopProjectLifecycle(bridge, entry.id);
        if (native.kind === 'error' || native.kind === 'purged') return 'unavailable' as const;
        if (native.kind === 'found' && native.state === 'trashed') return 'unavailable' as const;
        if (
          native.kind === 'missing' &&
          storage.getItem(`joy-media.project-head-binding.v1:${entry.id}`) !== null
        )
          return 'unavailable' as const;
      }
      // Recheck after all async validation, immediately before activation.
      if (pendingFolderCreateBlocksOpen(storage, entry.id) || packageBlocksOpen(entry.id))
        return 'unavailable' as const;
      if (protectWorkspaceNavigation()) return 'draft-blocked' as const;
      const now = new Date().toISOString();
      upsertCatalogProject(storage, { ...entry, updatedAt: now });
      saveActiveProjectId(storage, entry.id);
      setActiveProjectId(entry.id);
      return 'opened' as const;
    },
    [storage, protectWorkspaceNavigation, packageBlocksOpen],
  );

  const openSavedNativeProject = useCallback(
    async (projectId: string, signal: AbortSignal) => {
      const assertOpenCurrent = () => {
        signal.throwIfAborted();
        writer.assertActive();
        if (pendingFolderCreateBlocksOpen(storage, projectId) || packageBlocksOpen(projectId))
          throw new Error(PENDING_FOLDER_OPEN_MESSAGE);
      };
      assertOpenCurrent();
      const bridge = window.joyDesktop;
      if (!bridge?.channels?.includes('desktop.media.project.head.get'))
        throw new Error('Saved local projects are unavailable.');
      const native = await import('./project-head-client.js');
      assertOpenCurrent();
      if (!native.isProjectHeadProjectId(projectId))
        throw new Error('Enter a valid saved project ID.');
      if (bridge.channels.includes('desktop.media.project.lifecycle.get')) {
        const lifecycle = await native.readDesktopProjectLifecycle(bridge, projectId);
        assertOpenCurrent();
        if (lifecycle.kind === 'error' || lifecycle.kind === 'purged')
          throw new Error('Could not verify that the saved project is available.');
        if (lifecycle.kind === 'found' && lifecycle.state === 'trashed')
          throw new Error('Restore this project from Trash before opening it.');
        if (
          lifecycle.kind === 'missing' &&
          storage.getItem(`joy-media.project-head-binding.v1:${projectId}`) !== null
        )
          throw new Error(
            'The native project is missing. Preserve its recovery data before repair.',
          );
      }
      const previous = getCatalogProject(storage, projectId);
      if (previous?.trashedAt !== undefined)
        throw new Error('Restore this project from Trash before opening it.');
      if (previous !== undefined) {
        assertOpenCurrent();
        const opened = await openProject(previous);
        if (opened === 'unavailable') {
          assertOpenCurrent();
          throw new Error('The saved project is unavailable.');
        }
        return;
      }
      const client = new native.ProjectHeadClient({
        transport: native.createDesktopProjectHeadTransport(bridge),
        store: new native.IndexedDbPendingProjectHeadStore(),
      });
      const head = await client.get(projectId);
      assertOpenCurrent();
      if (head.kind !== 'found')
        throw new Error('No saved project matches this ID in the current Desktop profile.');
      const { timeline, visual } = head.bundle;
      const entry: ProjectCatalogEntry = {
        id: projectId,
        title: visual.title,
        createdAt: visual.createdAt,
        updatedAt: visual.updatedAt,
        timelineProjectId: timeline.id,
        visualProjectId: visual.id,
      };
      const adoption = await import('./native-editor-draft-adoption.js');
      assertOpenCurrent();
      adoption.adoptNativeEditorSessionDraft(storage, entry, head.bundle, writer);
      const now = new Date().toISOString();
      upsertCatalogProject(storage, { ...entry, updatedAt: now });
      if (protectWorkspaceNavigation()) return;
      saveActiveProjectId(storage, entry.id);
      setActiveProjectId(entry.id);
    },
    [openProject, storage, writer, protectWorkspaceNavigation, packageBlocksOpen],
  );

  const importProjectFromFile = useCallback(
    async (file: File) => {
      let nativeImportIdForAbort: string | undefined;
      const attemptedImportedAssetIds = new Set<string>();
      try {
        assertPackageAllocationAvailable();
        if (supportsNativePackageImport(window.joyDesktop))
          throw new Error(
            'Use the native File menu import. Browser package import is unavailable on this build.',
          );
        const pkg = parseProjectPackage(JSON.parse(await file.text()));
        assertPackageAllocationAvailable();
        const bridge = window.joyDesktop;
        if (supportsNativePackageImport(bridge))
          throw new Error('Native package import is required. No legacy fallback was used.');
        const sourceId = pkg.source.id.trim();
        let allocateNewId = false;
        if (bridge?.channels?.includes('desktop.media.project.head.inspect')) {
          const native = await import('./project-head-client.js');
          if (native.isProjectHeadProjectId(sourceId)) {
            const status = await native.inspectDesktopProjectHead(bridge, sourceId);
            allocateNewId = status.kind !== 'missing';
          }
        }
        const nativeMediaChannels = [
          'desktop.media.project.import.asset.begin',
          'desktop.media.project.import.asset.chunk',
          'desktop.media.project.import.asset.finish',
          'desktop.media.project.import.commit',
          'desktop.media.project.import.abort',
        ] as const;
        const nativeMediaImport =
          bridge !== undefined &&
          nativeMediaChannels.every((channel) => bridge.channels?.includes(channel) === true);
        const nativeImportId = nativeMediaImport ? crypto.randomUUID() : undefined;
        nativeImportIdForAbort = nativeImportId;
        let packageSettlementPending = false;
        const imported = await importProjectPackage(storage, pkg, {
          allocateNewId,
          assetWriter: async ({ assetId, blob, record }) => {
            attemptedImportedAssetIds.add(assetId);
            if (record.sha256 === undefined || record.bytes === undefined)
              throw new Error(
                `Imported asset “${record.displayName}” is missing integrity metadata.`,
              );
            const cache = await originalAssetCachePromise;
            await cache.put(
              {
                assetId,
                sha256: record.sha256,
                bytes: record.bytes,
                mimeType: record.descriptor?.mimeType ?? blob.type,
              },
              blob,
            );
            if (bridge === undefined || nativeImportId === undefined) return;
            const invoke = bridge.invoke.bind(bridge);
            await invoke('desktop.media.project.import.asset.begin', {
              importId: nativeImportId,
              id: assetId,
              kind: record.kind,
              displayName: record.displayName,
              sha256: record.sha256,
              bytes: record.bytes,
              descriptor: record.descriptor,
            });
            const chunkBytes = 8 * 1024 * 1024;
            let offset = 0;
            while (offset < blob.size) {
              const piece = new Uint8Array(
                await blob.slice(offset, Math.min(blob.size, offset + chunkBytes)).arrayBuffer(),
              );
              await invoke('desktop.media.project.import.asset.chunk', {
                importId: nativeImportId,
                assetId,
                offset,
                bytes: piece,
              });
              offset += piece.byteLength;
            }
            await invoke('desktop.media.project.import.asset.finish', {
              importId: nativeImportId,
              assetId,
            });
          },
          ...(nativeImportId === undefined
            ? {}
            : {
                afterCommit: async () => {
                  if (attemptedImportedAssetIds.size === 0) return;
                  let packageSettled = false;
                  const settlePackageImport = async (): Promise<void> => {
                    if (packageSettled) return;
                    const res = await bridge!.invoke('desktop.media.project.import.commit', {
                      importId: nativeImportId,
                      settleAttached: true,
                    });
                    if (
                      typeof res === 'object' &&
                      res !== null &&
                      'ok' in res &&
                      (res as { readonly ok?: unknown }).ok === false
                    ) {
                      const resRecord = res as Record<string, unknown>;
                      const errText =
                        typeof resRecord['error'] === 'string'
                          ? resRecord['error']
                          : 'Project import settlement acknowledgement failed.';
                      throw new Error(errText);
                    }
                    packageSettled = true;
                  };
                  try {
                    await settlePackageImport();
                  } catch {
                    pendingImportCleanupRegistry.register(settlePackageImport);
                    packageSettlementPending = true;
                  }
                },
              }),
        });
        const missing = imported.missingAssetIds.length;
        const baseResultNotice =
          missing === 0
            ? `Imported “${imported.entry.title}” with all media available.`
            : `Imported “${imported.entry.title}”; ${missing} media ${missing === 1 ? 'file needs' : 'files need'} relinking.`;
        const resultNotice = packageSettlementPending
          ? `${baseResultNotice} Native media settlement acknowledgement will retry automatically.`
          : baseResultNotice;
        // Package import is already committed. Activation refusal is not an
        // import failure and must not enter the asset rollback path.
        const opened = await openProject(imported.entry).catch(() => 'unavailable' as const);
        setProjectPackageNotice({
          message:
            opened === 'draft-blocked'
              ? resultNotice +
                ' Available in Projects Library. Finish the Monitor draft before switching.'
              : opened === 'unavailable'
                ? resultNotice + ' Could not open automatically; find it in Projects Library.'
                : resultNotice,
        });
      } catch (error) {
        const bridge = window.joyDesktop;
        if (
          bridge?.channels?.includes('desktop.media.project.import.abort') === true &&
          nativeImportIdForAbort !== undefined
        ) {
          await bridge
            .invoke('desktop.media.project.import.abort', { importId: nativeImportIdForAbort })
            .catch(() => undefined);
        }
        if (attemptedImportedAssetIds.size > 0) {
          try {
            const cache = await originalAssetCachePromise;
            await Promise.all(
              [...attemptedImportedAssetIds].map((assetId) =>
                cache.remove(assetId).catch(() => undefined),
              ),
            );
          } catch {
            // Preserve the original import error; cache cleanup is best effort.
          }
        }
        setProjectPackageNotice({
          message:
            error instanceof Error
              ? `Project import failed: ${error.message}`
              : 'Project import failed.',
        });
      }
    },
    [openProject, pendingImportCleanupRegistry, storage, assertPackageAllocationAvailable],
  );

  const importNativePackage = useCallback(async () => {
    const bridge = window.joyDesktop;
    const owner = nativePackageOwner.current;
    const initial = nativePackageStateRef.current;
    if (nativePackageBusyRef.current || initial.kind !== 'ready') return;
    if ((initial.recovery?.length ?? 0) > 0) {
      setNativePackageMessage('Recover the saved import before starting another import.');
      return;
    }
    if (
      !owner ||
      !bridge ||
      !supportsNativePackageImport(bridge) ||
      !bridge.channels.includes('desktop.media.project.head.get') ||
      !bridge.channels.includes('desktop.media.project.head.put')
    ) {
      setNativePackageMessage(
        'Native project package import is unavailable in this build. Preserve any pending request.',
      );
      return;
    }
    if (folderCreateInFlight.current || storage.getItem(PENDING_FOLDER_CREATE_KEY) !== null) {
      setNativePackageMessage('Reconcile the pending project creation before importing a package.');
      return;
    }
    const originalActive = loadActiveProjectId(storage);
    const current = () => {
      try {
        writer.assertActive();
        return nativePackageOwner.current === owner && window.joyDesktop === bridge;
      } catch {
        return false;
      }
    };
    const canProceed = () => {
      try {
        return (
          current() &&
          loadActiveProjectId(storage) === originalActive &&
          !folderCreateInFlight.current &&
          storage.getItem(PENDING_FOLDER_CREATE_KEY) === null &&
          !protectWorkspaceNavigation()
        );
      } catch {
        return false;
      }
    };
    if (!canProceed()) return;
    const requireCurrent = () => {
      if (!canProceed()) throw new Error('Project package import authority changed.');
    };
    nativePackageBusyRef.current = true;
    setNativePackageBusy(true);
    setNativePackageMessage(undefined);
    try {
      const {
        runNativePackageImport,
        createNativePackageAdoption,
        packageImportFailureMessage,
        assertPackageCatalogReadable,
      } = await loadNativePackageClient();
      requireCurrent();
      assertPackageCatalogReadable(storage);
      const canAdopt = () => {
        try {
          assertPackageCatalogReadable(storage);
          return canProceed();
        } catch {
          return false;
        }
      };
      const adoption = createNativePackageAdoption({
        bridge,
        storage,
        writer,
        canProceed: canAdopt,
        flush: () => storageFlushRef.current?.flushNow(),
      });
      const result = await runNativePackageImport({
        bridge,
        store: nativePackageStore,
        current,
        canProceed: canAdopt,
        allocateId: () => crypto.randomUUID(),
        changed: (pending) => {
          if (current()) publishNativePackageState({ kind: 'ready', pending });
        },
        approve: (summary, recovery) =>
          new Promise<boolean>((settle) => {
            if (!canProceed()) {
              settle(false);
              return;
            }
            const request = { summary, recovery, settle };
            nativePackageApprovalRef.current = request;
            setNativePackageApproval(request);
          }),
        adopt: (confirmation, prior) => adoption.adopt(confirmation, prior),
        verifyAdoption: (confirmation, prior) => adoption.verify(confirmation, prior),
      });
      if (!current()) return;
      if (result.kind === 'complete') {
        const confirmation = result.confirmation;
        const missing = confirmation.media.missing;
        let message =
          'Imported “' +
          confirmation.title +
          '”' +
          (missing
            ? '; ' + missing + ' media files need relinking.'
            : ' with all media available.');
        if (confirmation.cleanupWarning) message += ' Folder staging cleanup needs attention.';
        if (canProceed()) {
          saveActiveProjectId(storage, confirmation.projectId);
          setActiveProjectId(confirmation.projectId);
        } else {
          message += ' Available in Projects Library.';
        }
        setNativePackageMessage(undefined);
        setProjectPackageNotice({ message });
      } else if (result.kind !== 'canceled') {
        setNativePackageMessage(packageImportFailureMessage(result));
      }
    } catch {
      if (current())
        setNativePackageMessage(
          'Project import is unresolved. Preserve the original package for recovery.',
        );
    } finally {
      if (current()) {
        try {
          const { assertPackageCatalogReadable } = await loadNativePackageClient();
          assertPackageCatalogReadable(storage);
          const pending = await nativePackageStore.read();
          if (current()) publishNativePackageState({ kind: 'ready', pending });
        } catch {
          if (current()) publishNativePackageState({ kind: 'unavailable' });
        }
      }
      if (nativePackageOwner.current === owner) {
        decideNativePackage(false);
        nativePackageBusyRef.current = false;
        setNativePackageBusy(false);
      }
    }
  }, [
    storage,
    writer,
    nativePackageStore,
    protectWorkspaceNavigation,
    publishNativePackageState,
    decideNativePackage,
  ]);

  const finishNativeFolderCreate = useCallback(
    async (raw: string) => {
      if (folderCreateInFlight.current) throw new Error('Project creation is already running.');
      const pending = readPendingFolderCreate(raw);
      if (pending === undefined)
        throw new Error('The saved creation request is unreadable. Preserve it for recovery.');
      const bridge = window.joyDesktop;
      if (
        !bridge?.channels?.includes(
          pending.version === 2 ? FOLDER_DUPLICATE_CHANNEL : 'desktop.media.project.folder.create',
        ) ||
        !bridge.channels.includes('desktop.media.project.head.get') ||
        !bridge.channels.includes('desktop.media.project.head.put')
      )
        throw new Error(
          'Native project folder creation is unavailable. The exact request was preserved.',
        );
      const current = () => {
        if (!folderCreateOwner.current || window.joyDesktop !== bridge) return false;
        try {
          writer.assertActive();
          return storage.getItem(PENDING_FOLDER_CREATE_KEY) === raw;
        } catch {
          return false;
        }
      };
      if (!current()) throw new Error('The creation request no longer belongs to this editor.');
      folderCreateInFlight.current = true;
      setFolderCreateBusy(true);
      setFolderCreateNotice(undefined);
      try {
        const catalog = await loadNativePackageClient();
        if (!current()) throw new Error('Creation ownership changed. Preserve the exact request.');
        catalog.assertPackageCatalogReadable(storage);
        // The exact request is staged before IPC. The shell's existing flush
        // request is best effort; this does not assert crash-durable storage.
        storageFlushRef.current?.flushNow();
        if (pending.version === 2) {
          const request = pending.request;
          const outcome = await duplicateDesktopFolderProject(bridge, request);
          if (!current())
            throw new Error('Duplicate ownership changed; preserve the exact request.');
          if (outcome.kind === 'refused') {
            // The native adapter reports refusal only before destination publication
            // and only when no destination intent is present.
            storage.removeItem(PENDING_FOLDER_CREATE_KEY);
            if (storage.getItem(PENDING_FOLDER_CREATE_KEY) !== null)
              throw new Error('The refused duplicate request could not be retired.');
            setPendingFolderCreateRaw(null);
            storageFlushRef.current?.flushNow();
            throw new Error(folderDuplicateFailureMessage(outcome.code));
          }
          if (outcome.kind !== 'created')
            throw new Error(folderDuplicateFailureMessage(outcome.code));
          const adoption = catalog.createNativePackageAdoption({
            bridge,
            storage,
            writer,
            canProceed: current,
            flush: () => storageFlushRef.current?.flushNow(),
          });
          const expected = {
            projectId: request.projectId,
            title: request.title,
            revision: outcome.revision,
            expectedBundleDigest: request.bundleSha256,
          };
          const adopted = await adoption.adopt(expected, undefined);
          if (
            !current() ||
            adopted.revision !== outcome.revision ||
            adopted.bundleDigest !== request.bundleSha256
          )
            throw new Error(
              'The duplicate was created but its exact local adoption is unresolved.',
            );
          const verified = await adoption.verify(expected, adopted);
          if (!current() || !verified || !verified())
            throw new Error('The duplicate local publication could not be verified.');
          const entry = catalog.getPackageCatalogProject(storage, request.projectId);
          if (!entry || entry.trashedAt !== undefined || entry.title !== request.title)
            throw new Error('The duplicate catalog card is unresolved.');
          storage.removeItem(PENDING_FOLDER_CREATE_KEY);
          if (storage.getItem(PENDING_FOLDER_CREATE_KEY) !== null)
            throw new Error('The duplicate request could not be retired.');
          setPendingFolderCreateRaw(null);
          storageFlushRef.current?.flushNow();
          setFolderCreateNotice(
            outcome.cleanupWarning
              ? 'Project duplicated; folder staging cleanup needs attention.'
              : undefined,
          );
          return entry;
        }
        const { request, title, locationToken } = pending;
        const outcome = await createDesktopFolderProject(bridge, title, request, locationToken);
        if (!current())
          throw new Error(
            'Creation ownership changed. Reconcile the saved request before retrying.',
          );
        if (outcome.kind === 'location-unavailable') {
          storage.removeItem(PENDING_FOLDER_CREATE_KEY);
          if (storage.getItem(PENDING_FOLDER_CREATE_KEY) !== null)
            throw new Error('The unused project creation request could not be retired.');
          setPendingFolderCreateRaw(null);
          storageFlushRef.current?.flushNow();
          throw new Error('Select the project location again before creating this project.');
        }
        if (outcome.kind === 'pending')
          throw new Error(
            'Native creation has an uncertain outcome. Retry the same saved request; no second project was created by the editor.',
          );
        if (outcome.kind === 'error')
          throw new Error(
            'Native folder creation reported ' +
              outcome.code +
              (outcome.cleanupWarning ? '; cleanup needs attention' : '') +
              (outcome.recovery ? '; recovery operation ' + outcome.recovery.operationId : '') +
              '. The exact creation request is preserved for reconciliation.',
          );

        const [native, adoption, lifecycleModule] = await Promise.all([
          import('./project-head-client.js'),
          import('./native-editor-draft-adoption.js'),
          import('./project-head-lifecycle.js'),
        ]);
        if (!current()) throw new Error('Project was created; local adoption is pending.');
        const pendingHeads = new native.IndexedDbPendingProjectHeadStore();
        if ((await pendingHeads.read(request.projectId)) !== undefined)
          throw new Error(
            'A separate saved edit needs reconciliation before opening this project.',
          );
        if (!current()) throw new Error('Project was created; local adoption is pending.');
        const client = new native.ProjectHeadClient({
          transport: native.createDesktopProjectHeadTransport(bridge),
          store: pendingHeads,
        });
        const head = await client.get(request.projectId);
        if (!current()) throw new Error('Project was created; local adoption is pending.');
        if (
          head.kind !== 'found' ||
          head.revision !== outcome.revision ||
          canonicalFolderCreateJson(head.bundle) !== canonicalFolderCreateJson(request.bundle)
        )
          throw new Error(
            'The created project head could not be verified against its exact request. No legacy fallback was used.',
          );

        const { timeline, visual } = head.bundle;
        const canvas = visual.compositions[visual.rootCompositionId]!;
        const entry: ProjectCatalogEntry = {
          id: request.projectId,
          title: visual.title,
          createdAt: visual.createdAt,
          updatedAt: visual.updatedAt,
          timelineProjectId: timeline.id,
          visualProjectId: visual.id,
          canvas: { width: canvas.width, height: canvas.height },
          durationUs: 0,
        };
        const previous = catalog.getPackageCatalogProject(storage, entry.id);
        if (
          previous !== undefined &&
          (previous.trashedAt !== undefined ||
            previous.title !== entry.title ||
            previous.timelineProjectId !== entry.timelineProjectId ||
            previous.visualProjectId !== entry.visualProjectId)
        )
          throw new Error(
            'The local project card differs from the creation request. Preserve both records for recovery.',
          );

        const loaded = adoption.loadAdoptedNativeEditorSessionDraft(storage, entry, writer);
        const draft =
          loaded.kind === 'found'
            ? loaded.draft
            : loaded.kind === 'missing' && previous === undefined
              ? adoption.adoptNativeEditorSessionDraft(storage, entry, head.bundle, writer)
              : undefined;
        if (
          draft?.bundle === undefined ||
          canonicalFolderCreateJson(draft.bundle) !== canonicalFolderCreateJson(head.bundle)
        )
          throw new Error(
            'The local draft is unavailable or differs from the saved project. Preserve it for recovery.',
          );

        // Reuse the existing authoritative witness/binding path. A missing head
        // is never eligible for legacy promotion in this creation operation.
        const lifecycle = new lifecycleModule.ProjectHeadLifecycle({
          client,
          storage,
          policyDigest: 'desktop-editor-authority-v1',
          operationDigest: 'desktop-editor-snapshot-v1',
          canPromoteLegacy: () => false,
        });
        try {
          const bound = await lifecycle.open(entry, () => draft.bundle, current);
          if (
            !current() ||
            bound.kind !== 'bound' ||
            bound.localState !== 'matched' ||
            bound.revision !== head.revision ||
            canonicalFolderCreateJson(bound.bundle) !== canonicalFolderCreateJson(head.bundle)
          )
            throw new Error('The new project could not be bound to the confirmed folder revision.');
        } finally {
          lifecycle.cancel();
        }
        if (!current()) throw new Error('Project was created; local adoption is pending.');
        catalog.assertPackageCatalogReadable(storage);
        const latestCard = catalog.getPackageCatalogProject(storage, entry.id);
        if (previous === undefined && latestCard === undefined)
          catalog.insertPackageCatalogProject(storage, entry);
        else if (canonicalFolderCreateJson(latestCard) !== canonicalFolderCreateJson(previous))
          throw new Error('Project catalog changed; preserve the exact creation request.');
        // Publish the card before retiring the exact pending request. Never
        // activate a project whose receipt or adopted draft is still unresolved.
        if (catalog.getPackageCatalogProject(storage, entry.id) === undefined || !current())
          throw new Error('Project was created; local catalog publication is pending.');
        storage.removeItem(PENDING_FOLDER_CREATE_KEY);
        if (storage.getItem(PENDING_FOLDER_CREATE_KEY) !== null)
          throw new Error('The creation request could not be retired. Keep it for reconciliation.');
        setPendingFolderCreateRaw(null);
        storageFlushRef.current?.flushNow();
        const notice = outcome.cleanupWarning
          ? 'Project created; folder staging cleanup needs attention.'
          : undefined;
        setFolderCreateNotice(notice);
        if (loadActiveProjectId(storage) !== null || protectWorkspaceNavigation()) return;
        writer.assertActive();
        saveActiveProjectId(storage, entry.id);
        setActiveProjectId(entry.id);
        if (notice !== undefined) setProjectPackageNotice({ message: notice });
      } catch (error) {
        if (folderCreateOwner.current) {
          setFolderCreateNotice(
            error instanceof Error ? error.message : 'Project creation is unresolved.',
          );
        }
        throw error;
      } finally {
        folderCreateInFlight.current = false;
        if (folderCreateOwner.current) setFolderCreateBusy(false);
      }
    },
    [storage, writer, protectWorkspaceNavigation],
  );

  const retryFolderCreate = useCallback(async () => {
    writer.assertActive();
    const raw = storage.getItem(PENDING_FOLDER_CREATE_KEY);
    if (raw === null) throw new Error('No pending project creation was found.');
    await finishNativeFolderCreate(raw);
  }, [storage, writer, finishNativeFolderCreate]);

  const createProject = useCallback(
    async (title: string, spec: NewProjectSpec, locationToken?: string) => {
      if (protectWorkspaceNavigation()) return;
      writer.assertActive();
      assertPackageAllocationAvailable();
      if (folderCreateInFlight.current || storage.getItem(PENDING_FOLDER_CREATE_KEY) !== null)
        throw new Error('Reconcile the existing project creation before starting another.');
      const bridge = window.joyDesktop;
      const folderSupported =
        bridge?.channels?.includes('desktop.media.project.folder.create') === true;
      if (
        folderSupported &&
        (!bridge?.channels.includes('desktop.media.project.head.get') ||
          !bridge.channels.includes('desktop.media.project.head.put'))
      )
        throw new Error('Native folder creation cannot be verified in this Desktop build.');
      if (folderSupported && !validFolderCreateTitle(title))
        throw new Error(
          'Enter a valid project name of 1 to 255 characters without control characters.',
        );
      if (folderSupported) {
        const catalog = await loadNativePackageClient();
        writer.assertActive();
        assertPackageAllocationAvailable();
        if (
          window.joyDesktop !== bridge ||
          folderCreateInFlight.current ||
          storage.getItem(PENDING_FOLDER_CREATE_KEY) !== null ||
          protectWorkspaceNavigation()
        )
          throw new Error('Project creation authority changed.');
        catalog.assertPackageCatalogReadable(storage);
      }
      const id =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : 'project-' + Date.now();
      const now = new Date().toISOString();
      const seeds = createBlankProjectDocuments(id, title, now, spec.canvas, spec.presetId);
      if (folderSupported) {
        const pending: PendingFolderCreate = {
          version: 1,
          title,
          ...(locationToken === undefined ? {} : { locationToken }),
          request: {
            version: 1,
            projectId: id,
            requestKey: crypto.randomUUID(),
            expectedRevision: null,
            policyDigest: FOLDER_CREATE_POLICY,
            operationDigest: FOLDER_CREATE_OPERATION,
            bundle: { ...seeds, lookInstances: emptyLookInstancesDocument(id) },
          },
        };
        const raw = JSON.stringify(pending);
        if (readPendingFolderCreate(raw) === undefined)
          throw new Error('Could not construct a valid native project creation request.');
        storage.setItem(PENDING_FOLDER_CREATE_KEY, raw);
        if (storage.getItem(PENDING_FOLDER_CREATE_KEY) !== raw)
          throw new Error(
            'Could not preserve the exact creation request. No native request was sent.',
          );
        setPendingFolderCreateRaw(raw);
        await finishNativeFolderCreate(raw);
        return;
      }
      // Browser and explicitly older Desktop bridges retain their existing route.
      new EditorSession(storage, seeds.timeline, seeds.visual, {}, writer);
      const entry: ProjectCatalogEntry = {
        id,
        title,
        createdAt: now,
        updatedAt: now,
        timelineProjectId: id,
        visualProjectId: id,
        canvas: { width: spec.canvas.width, height: spec.canvas.height },
        durationUs: 0,
      };
      upsertCatalogProject(storage, entry);
      saveActiveProjectId(storage, id);
      setActiveProjectId(id);
    },
    [
      storage,
      writer,
      protectWorkspaceNavigation,
      finishNativeFolderCreate,
      assertPackageAllocationAvailable,
    ],
  );

  const resolveLibraryDraft = useCallback(
    async (entry: ProjectCatalogEntry) => {
      if (packageBlocksOpen(entry.id))
        throw new Error('Reconcile the project package import before editing this project.');
      const lifecycle = await createDesktopProjectLifecycle?.(entry.id);
      if (lifecycle === undefined) return undefined;
      const isWriterCurrent = () => {
        try {
          writer.assertActive();
          return true;
        } catch {
          return false;
        }
      };
      let keep = false;
      try {
        const adoption = await import('./native-editor-draft-adoption.js');
        writer.assertActive();
        const loaded = adoption.loadAdoptedNativeEditorSessionDraft(storage, entry, writer);
        if (loaded.kind !== 'found' && loaded.kind !== 'missing') {
          throw new Error(
            'Could not read the current draft. Open the project to check saved recovery copies.',
          );
        }
        let adopted = loaded.kind === 'found' ? loaded.draft : undefined;
        const readLocal = () =>
          adopted === undefined
            ? hydrateLegacyEditorSessionDraft(storage, entry, writer).bundle
            : readCompleteEditorSessionBundle(adopted.session);
        let result = await lifecycle.open(entry, readLocal, isWriterCurrent);
        if (result.kind === 'native-newer') {
          const latestRevision = result.headRevision;
          adopted = adoption.adoptNativeEditorSessionDraft(
            storage,
            entry,
            result.headBundle,
            writer,
          );
          result = await lifecycle.open(entry, readLocal, isWriterCurrent);
          if (result.kind !== 'bound' || result.revision !== latestRevision) {
            throw new Error('The saved revision changed while opening the draft. Try again.');
          }
        }
        if (result.kind === 'legacy-recovery' && adopted === undefined) return undefined;
        if (
          (result.kind !== 'bound' || result.localState !== 'matched') &&
          result.kind !== 'promoted' &&
          result.kind !== 'local-draft'
        ) {
          throw new Error(
            'Could not verify the current draft. Open the project to check saved recovery copies.',
          );
        }
        writer.assertActive();
        const seeds = seedsForCatalogEntry(entry);
        const session =
          adopted?.session ??
          new EditorSession(
            storage,
            seeds.timeline,
            seeds.visual,
            { preserveOptionalAbsence: true },
            writer,
          );
        const bundle = readCompleteEditorSessionBundle(session);
        if (bundle === undefined) throw new Error('The current draft is incomplete.');
        keep = true;
        return { lifecycle, session, bundle, isWriterCurrent };
      } finally {
        if (!keep) lifecycle.cancel();
      }
    },
    [createDesktopProjectLifecycle, storage, writer, packageBlocksOpen],
  );
  const renameProject = useCallback(
    async (entry: ProjectCatalogEntry, title: string) => {
      const current = await resolveLibraryDraft(entry);
      if (current === undefined) return renameProjectLifecycle(storage, entry, title);
      try {
        const renamed = await renameProjectLifecycle(storage, entry, title, current.session);
        const bundle = readCompleteEditorSessionBundle(current.session);
        const saved =
          bundle === undefined
            ? undefined
            : await current.lifecycle.save(bundle, current.isWriterCurrent);
        if (saved?.kind !== 'saved') {
          throw new Error(
            'The rename is kept in your local draft. Open the project to check the saved revision.',
          );
        }
        return renamed;
      } finally {
        current.lifecycle.cancel();
      }
    },
    [resolveLibraryDraft, storage],
  );
  const duplicateProject = useCallback(
    async (entry: ProjectCatalogEntry, title: string) => {
      const bridge = window.joyDesktop;
      const assertAvailable = () => {
        writer.assertActive();
        assertPackageAllocationAvailable();
        if (
          window.joyDesktop !== bridge ||
          folderCreateInFlight.current ||
          storage.getItem(PENDING_FOLDER_CREATE_KEY) !== null ||
          loadActiveProjectId(storage) !== null
        )
          throw new Error('Reconcile the existing project operation before duplicating.');
      };
      assertAvailable();
      const folderAware =
        bridge?.channels?.some(
          (channel) =>
            channel === 'desktop.media.project.folder.create' ||
            channel === 'desktop.media.project.folder.import-stream' ||
            channel === FOLDER_DUPLICATE_CHANNEL ||
            channel === 'desktop.media.project.folder.package-import',
        ) === true;
      if (folderAware && isProjectHeadProjectId(entry.id)) {
        const { inspectFolderMediaImport } = await import('./folder-media-preview.js');
        assertAvailable();
        const disposition = await inspectFolderMediaImport(entry.id);
        assertAvailable();
        if (disposition.kind === 'unavailable')
          throw new Error(
            'The saved project folder authority could not be verified. No local-only duplicate was created.',
          );
        if (disposition.kind === 'ready') {
          if (!bridge?.channels?.includes(FOLDER_DUPLICATE_CHANNEL))
            throw new Error(
              'This Desktop build cannot duplicate a saved folder. Use the native CLI saved-revision duplicate command.',
            );
          if (!validFolderCreateTitle(title)) throw new Error('Enter a valid project name.');
          const pending = await prepareLibraryFolderDuplicate({
            bridge,
            storage,
            writer,
            entry,
            sourceRevision: disposition.revision,
            title,
            projectId: crypto.randomUUID(),
            requestKey: crypto.randomUUID(),
            assertCurrent: assertAvailable,
          });
          assertAvailable();
          const catalog = await loadNativePackageClient();
          assertAvailable();
          catalog.assertPackageCatalogReadable(storage);
          if (catalog.getPackageCatalogProject(storage, pending.request.projectId) !== undefined)
            throw new Error('The proposed duplicate identity is already in use.');
          const raw = JSON.stringify(pending);
          if (readPendingFolderCreate(raw) === undefined)
            throw new Error('Could not construct a valid folder duplicate request.');
          storage.setItem(PENDING_FOLDER_CREATE_KEY, raw);
          if (storage.getItem(PENDING_FOLDER_CREATE_KEY) !== raw)
            throw new Error(
              'Could not preserve the duplicate request. No native request was sent.',
            );
          setPendingFolderCreateRaw(raw);
          return await finishNativeFolderCreate(raw);
        }
        // Only an explicitly unbound native source may use the legacy route.
      }
      const current = await resolveLibraryDraft(entry);
      if (current === undefined) {
        assertAvailable();
        return duplicateProjectLifecycle(storage, entry, title);
      }
      try {
        assertAvailable();
        return await duplicateProjectLifecycle(storage, entry, title, {
          sourceBundle: current.bundle,
        });
      } finally {
        current.lifecycle.cancel();
      }
    },
    [
      resolveLibraryDraft,
      storage,
      writer,
      assertPackageAllocationAvailable,
      finishNativeFolderCreate,
    ],
  );
  const trashProject = useCallback(
    async (entry: ProjectCatalogEntry) => {
      if (packageBlocksOpen(entry.id))
        throw new Error('Reconcile the project package import first.');
      const bridge = window.joyDesktop;
      if (
        bridge?.channels?.includes('desktop.media.project.lifecycle.get') &&
        bridge.channels.includes('desktop.media.project.lifecycle.transition') &&
        isProjectHeadProjectId(entry.id)
      ) {
        const native = await readDesktopProjectLifecycle(bridge, entry.id);
        if (native.kind === 'error') throw new Error('Could not verify the saved project state.');
        if (native.kind === 'purged')
          throw new Error('This saved project was permanently deleted.');
        if (
          native.kind === 'missing' &&
          storage.getItem(`joy-media.project-head-binding.v1:${entry.id}`) !== null
        )
          throw new Error('The native project is missing; its recovery data was preserved.');
        if (native.kind === 'found' && native.state === 'active') {
          const result = await transitionDesktopProjectLifecycle(bridge, {
            action: 'trash',
            projectId: entry.id,
            expectedRevision: native.revision,
            expectedGeneration: native.generation,
          });
          if (result.kind !== 'saved')
            throw new Error('The saved project changed. Refresh the Library and try again.');
        }
      }
      await trashProjectLifecycle(storage, entry);
    },
    [storage, packageBlocksOpen],
  );
  const restoreProject = useCallback(
    async (entry: ProjectCatalogEntry) => {
      if (packageBlocksOpen(entry.id))
        throw new Error('Reconcile the project package import first.');
      const bridge = window.joyDesktop;
      if (
        bridge?.channels?.includes('desktop.media.project.lifecycle.get') &&
        bridge.channels.includes('desktop.media.project.lifecycle.transition') &&
        isProjectHeadProjectId(entry.id)
      ) {
        const native = await readDesktopProjectLifecycle(bridge, entry.id);
        if (native.kind === 'error') throw new Error('Could not verify the saved project state.');
        if (native.kind === 'purged')
          throw new Error('This project was permanently deleted. Import an editable backup.');
        if (
          native.kind === 'missing' &&
          storage.getItem(`joy-media.project-head-binding.v1:${entry.id}`) !== null
        )
          throw new Error('The native project is missing; its recovery data was preserved.');
        if (native.kind === 'found' && native.state === 'trashed') {
          const result = await transitionDesktopProjectLifecycle(bridge, {
            action: 'restore',
            projectId: entry.id,
            expectedRevision: native.revision,
            expectedGeneration: native.generation,
          });
          if (result.kind !== 'saved')
            throw new Error('The saved project changed. Refresh the Library and try again.');
        }
      } else if (bridge?.channels?.includes('desktop.media.project.head.inspect')) {
        const native = await import('./project-head-client.js');
        if (
          native.isProjectHeadProjectId(entry.id) &&
          (await native.inspectDesktopProjectHead(bridge, entry.id)).kind === 'purged'
        )
          throw new Error('This project was permanently deleted. Import an editable backup.');
      }
      await restoreProjectLifecycle(storage, entry);
    },
    [storage, packageBlocksOpen],
  );
  const purgeProject = useCallback(
    async (entry: ProjectCatalogEntry) => {
      if (packageBlocksOpen(entry.id))
        throw new Error('Reconcile the project package import first.');
      const bridge = window.joyDesktop;
      if (bridge?.channels?.includes('desktop.media.project.head.get')) {
        const native = await import('./project-head-client.js');
        if (native.isProjectHeadProjectId(entry.id)) {
          if (!bridge.channels.includes('desktop.media.project.head.purge')) {
            throw new Error('This Desktop build cannot permanently delete the saved revision.');
          }
          writer.assertActive();
          const lifecycle = bridge.channels.includes('desktop.media.project.lifecycle.get')
            ? await native.readDesktopProjectLifecycle(bridge, entry.id)
            : undefined;
          writer.assertActive();
          if (lifecycle?.kind === 'error')
            throw new Error('Could not verify the saved project lifecycle.');
          if (lifecycle?.kind === 'found' && lifecycle.state !== 'trashed')
            throw new Error('Move the saved project to Trash before permanently deleting it.');
          if (
            lifecycle?.kind === 'missing' &&
            storage.getItem(`joy-media.project-head-binding.v1:${entry.id}`) !== null
          )
            throw new Error('The native project is missing; its recovery data was preserved.');
          await native.confirmDesktopProjectPurge(bridge, entry.id, lifecycle);
          writer.assertActive();
          const { APPROVED_PROJECT_HEAD_PENDING_DATABASE } =
            await import('./native-approved-project-head-client.js');
          for (const databaseName of [undefined, APPROVED_PROJECT_HEAD_PENDING_DATABASE]) {
            const pending = new native.IndexedDbPendingProjectHeadStore(databaseName);
            try {
              const serialized = await pending.read(entry.id);
              writer.assertActive();
              if (serialized !== undefined && !(await pending.remove(entry.id, serialized))) {
                throw new Error('Could not remove the project’s recovery data. Try again.');
              }
            } finally {
              await pending.close().catch(() => undefined);
            }
          }
          const { PROJECT_HEAD_BINDING_KEY_PREFIX } = await import('./project-head-lifecycle.js');
          writer.assertActive();
          storage.removeItem(`${PROJECT_HEAD_BINDING_KEY_PREFIX}${entry.id}`);
        }
      }
      const adoption = await import('./native-editor-draft-adoption.js');
      const adopted = adoption.purgeAdoptedNativeEditorSessionDraft(storage, entry, writer);
      if (adopted.kind !== 'purged')
        throw new Error('Could not remove the adopted Browser draft. Try again.');
      await purgeProjectLifecycle(storage, entry);
    },
    [storage, writer, packageBlocksOpen],
  );

  const backToLibrary = useCallback(() => {
    if (nativePackageBusyRef.current || protectWorkspaceNavigation()) return;
    clearActiveProjectId(storage);
    setActiveProjectId(null);
  }, [storage, protectWorkspaceNavigation]);

  const packageUi = (content: ReactNode) => (
    <>
      {content}
      {(nativePackageBusy ||
        nativePackageMessage !== undefined ||
        (nativePackageState.kind === 'ready' &&
          (nativePackageState.pending !== undefined ||
            (nativePackageState.recovery?.length ?? 0) > 0))) && (
        <section
          aria-label="Project package import status"
          className="project-lifecycle-recovery"
          data-package-status="true"
        >
          <div role={nativePackageBusy ? 'status' : 'alert'}>
            {nativePackageBusy
              ? 'Project package import in progress…'
              : (nativePackageMessage ?? 'A project package import needs reconciliation.')}
          </div>
          {nativePackageState.kind === 'ready' &&
            (nativePackageState.recovery?.length ?? 0) > 0 && (
              <>
                {nativePackageState.recovery?.map((issue) => (
                  <div key={issue.projectId}>
                    <p dir="auto">{issue.title}</p>
                    <p>Saved project ID: {issue.projectId}</p>
                    <p>{issue.reason}</p>
                  </div>
                ))}
                {activeProjectId === null ? (
                  <button
                    type="button"
                    onClick={() => setNativePackageRecoveryAttempt((attempt) => attempt + 1)}
                  >
                    Retry saved import recovery
                  </button>
                ) : (
                  <p>Return to Projects Library to retry saved import recovery.</p>
                )}
              </>
            )}
          {nativePackageState.kind === 'ready' && nativePackageState.pending && (
            <>
              <p dir="auto">{nativePackageState.pending.summary.title}</p>
              <p>Project ID: {nativePackageState.pending.summary.projectId}</p>
              <button
                type="button"
                disabled={
                  nativePackageBusy ||
                  (nativePackageState.recovery?.length ?? 0) > 0 ||
                  !supportsNativePackageImport(window.joyDesktop)
                }
                onClick={() => void importNativePackage()}
              >
                Reselect exact project package
              </button>
            </>
          )}
          {!nativePackageBusy &&
            nativePackageState.kind === 'ready' &&
            nativePackageState.pending === undefined &&
            (nativePackageState.recovery?.length ?? 0) === 0 && (
              <button type="button" onClick={() => setNativePackageMessage(undefined)}>
                Dismiss
              </button>
            )}
        </section>
      )}
      {nativePackageApproval !== undefined && (
        <NativePackageApprovalDialog
          summary={nativePackageApproval.summary}
          recovery={nativePackageApproval.recovery}
          decide={decideNativePackage}
        />
      )}
    </>
  );
  if (nativePackageState.kind !== 'ready') {
    return nativePackageState.kind === 'checking' ? (
      <EditorStatusPage
        title="Checking project recovery"
        description="Checking project package recovery state…"
        tone="pending"
      />
    ) : (
      <EditorStatusPage
        title="Project recovery unavailable"
        description="Project package recovery storage or project catalog is unavailable. Preserve the saved request and restart the editor before opening or creating projects."
        tone="error"
      />
    );
  }
  if (activeProjectId === null) {
    const pending =
      pendingFolderCreateRaw === null ? undefined : readPendingFolderCreate(pendingFolderCreateRaw);
    return packageUi(
      <ProjectLibrary
        {...(pendingFolderCreateRaw === null
          ? {}
          : {
              pendingFolderCreate: {
                title: pending?.title ?? 'Unresolved project creation',
                projectId: pending?.request.projectId,
                message:
                  folderCreateNotice ??
                  (pending === undefined
                    ? 'The saved creation request is unreadable. Preserve it for recovery.'
                    : pending.version === 2
                      ? 'A saved project duplicate needs reconciliation. Retry its exact request.'
                      : 'A saved project creation needs reconciliation. Retry its exact request.'),
              },
              ...(pending === undefined ? {} : { onRetryFolderCreate: retryFolderCreate }),
            })}
        folderCreateBusy={folderCreateBusy || nativePackageBusy}
        storage={storage}
        onOpen={openProject}
        {...(createDesktopProjectLifecycle === undefined
          ? {}
          : { onOpenSaved: openSavedNativeProject })}
        onCreate={createProject}
        onRename={renameProject}
        onDuplicate={duplicateProject}
        onTrash={trashProject}
        onRestore={restoreProject}
        onPurge={purgeProject}
      />,
    );
  }

  if (startupLifecycleState !== 'ready') {
    if (startupLifecycleState === 'blocked') {
      return <ProjectLifecycleRecovery onBackToLibrary={backToLibrary} />;
    }
    return (
      <EditorStatusPage
        title="Checking project"
        description="Checking saved project state…"
        tone="pending"
      />
    );
  }

  const renderWorkspace = (
    nativeSave?: DesktopProjectSaveStatus,
    adoptedDraft?: AdoptedNativeDraftSession,
  ) => (
    <EditorWorkspace
      key={activeProjectId}
      projectId={activeProjectId}
      joyAgentEngineClient={joyAgentEngineClientRef.current!}
      agentConnectionStatus={agentConnectionStatus}
      activeAgentRoute={activeAgentRoute}
      refreshAgentRoute={refreshAgentRoute}
      onRefreshWorkhorseSlot={() => {
        void refreshWorkhorseSlotFromDesktop().then(() => refreshAgentRoute());
      }}
      setAgentConnectionStatus={setAgentConnectionStatus}
      joyCodeAttachmentChips={joyCodeAttachmentChips}
      joyCodeLastSessionByProject={joyCodeLastSessionByProject}
      storage={storage}
      writer={writer}
      onBackToLibrary={backToLibrary}
      workspaceNavigationGuard={workspaceNavigationGuard}
      onImportProjectFile={importProjectFromFile}
      onImportNativePackage={
        supportsNativePackageImport(window.joyDesktop) ? importNativePackage : undefined
      }
      projectPackageNotice={projectPackageNotice}
      onProjectPackageNoticeShown={acknowledgeProjectPackageNotice}
      nativeSave={nativeSave}
      initialSession={adoptedDraft?.session}
      pendingImportCleanupRegistry={pendingImportCleanupRegistry}
    />
  );
  if (createDesktopProjectLifecycle === undefined || activeEntry === undefined) {
    return packageUi(renderWorkspace());
  }
  return packageUi(
    <DesktopProjectOpenGate
      key={activeProjectId}
      entry={activeEntry}
      createLifecycle={createDesktopProjectLifecycle}
      storage={storage}
      writer={writer}
      assetBlobLoader={async (assetId) => (await originalAssetCachePromise).get(assetId)}
      preventReopen={protectWorkspaceNavigation}
      onBack={backToLibrary}
    >
      {renderWorkspace}
    </DesktopProjectOpenGate>,
  );
}

const CONTROL_PLANE_PROJECT_ENSURE_MAX_ATTEMPTS = 8;
const CONTROL_PLANE_PROJECT_ENSURE_RETRY_INITIAL_MS = 2_000;
const CONTROL_PLANE_PROJECT_ENSURE_RETRY_MAX_MS = 60_000;
/** Bounded, ephemeral derived bytes for one active local observation run. */
const JOY_AGENT_OBSERVATION_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/** History entries name a clip by its media name, never by its id. */
function historyClipName(project: JoyProjectV1, clip: Clip): string {
  const mediaName = 'assetId' in clip ? project.assets[clip.assetId]?.displayName : undefined;
  return clipNameFromMedia(mediaName, 'clip');
}

type ImportDestination = {
  readonly compositionId: string;
  readonly instancePath: readonly string[];
};

export function retainAttachmentOwner(
  previous: JoyCodeAttachmentOwner | undefined,
  next: JoyCodeAttachmentOwner | undefined,
): JoyCodeAttachmentOwner | undefined {
  return previous?.projectId === next?.projectId && previous?.sessionId === next?.sessionId
    ? previous
    : next;
}

export function retainCodecVerifierAvailability(
  previous: { readonly hevc: boolean; readonly vp9: boolean },
  next: { readonly hevc: boolean; readonly vp9: boolean },
): { readonly hevc: boolean; readonly vp9: boolean } {
  return previous.hevc === next.hevc && previous.vp9 === next.vp9 ? previous : next;
}

export function retainPlaybackSnapshot(
  previous: PlaybackDiagnosticsSnapshot | undefined,
  next: PlaybackDiagnosticsSnapshot,
): PlaybackDiagnosticsSnapshot {
  if (
    previous !== undefined &&
    previous.sessionId === next.sessionId &&
    previous.clipId === next.clipId &&
    previous.sourceQuality === next.sourceQuality &&
    previous.decodedFrames === next.decodedFrames &&
    previous.droppedFrames === next.droppedFrames &&
    previous.presentationFrames === next.presentationFrames &&
    previous.presentationDrops === next.presentationDrops &&
    previous.decodeMisses === next.decodeMisses &&
    previous.callbackLatenessUs === next.callbackLatenessUs &&
    previous.p50DriftUs === next.p50DriftUs &&
    previous.p95DriftUs === next.p95DriftUs &&
    previous.maxDriftUs === next.maxDriftUs &&
    previous.stalls === next.stalls &&
    previous.maxStallUs === next.maxStallUs &&
    previous.quality === next.quality
  ) {
    return previous;
  }
  return next;
}

export function retainEmptyMissingMedia(
  previous: readonly MissingMediaEntry[],
  next: readonly MissingMediaEntry[],
): readonly MissingMediaEntry[] {
  return previous.length === 0 && next.length === 0 ? previous : next;
}

/** Identity is independent of current selection, playback and async renderer closure identity. */
export function sameImportDestination(a: ImportDestination, b: ImportDestination): boolean {
  return (
    a.compositionId === b.compositionId &&
    a.instancePath.length === b.instancePath.length &&
    a.instancePath.every((id, index) => id === b.instancePath[index])
  );
}

type ImportOwnerScope = {
  readonly controller: AbortController;
  readonly folderTarget?: FolderMediaImportTarget;
  readonly destination: ImportDestination;
  readonly current: () => boolean;
  readonly canNotify: () => boolean;
};

// Metadata-only retry buffer: if the writer is revoked after native publication,
// keep the exact returned receipt in memory. Never circumvent the guarded ledger.
const pendingFolderPublicationRecords = new Map<
  string,
  { readonly record: RetainedFolderPublication; readonly attached: boolean }
>();

function EditorWorkspace({
  projectId,
  joyAgentEngineClient,
  agentConnectionStatus,
  activeAgentRoute,
  refreshAgentRoute,
  onRefreshWorkhorseSlot,
  setAgentConnectionStatus,
  joyCodeAttachmentChips,
  joyCodeLastSessionByProject,
  storage,
  writer,
  onBackToLibrary,
  workspaceNavigationGuard,
  onImportProjectFile,
  onImportNativePackage,
  projectPackageNotice,
  onProjectPackageNoticeShown,
  nativeSave,
  initialSession,
  pendingImportCleanupRegistry,
}: {
  readonly projectId: string;
  readonly joyAgentEngineClient: ReturnType<typeof createJoyAgentEngineClient>;
  readonly agentConnectionStatus: ByokSessionStatus | undefined;
  readonly activeAgentRoute: ActiveAgentConnectionRoute | undefined;
  readonly refreshAgentRoute: () => void;
  readonly onRefreshWorkhorseSlot?: (() => void) | undefined;
  readonly setAgentConnectionStatus: (status: ByokSessionStatus | undefined) => void;
  readonly joyCodeAttachmentChips: JoyCodeAttachmentChips;
  readonly joyCodeLastSessionByProject: { current: Map<string, string> };
  readonly storage: GuardedBrowserStorage;
  readonly writer: ProjectWriterHandle;
  readonly onBackToLibrary: () => void;
  readonly workspaceNavigationGuard: { current: (() => boolean) | undefined };
  readonly onImportProjectFile: (file: File) => void | Promise<void>;
  readonly onImportNativePackage?: (() => void | Promise<void>) | undefined;
  readonly projectPackageNotice?: { readonly message: string } | undefined;
  readonly onProjectPackageNoticeShown: (notice: { readonly message: string }) => void;
  readonly nativeSave?: DesktopProjectSaveStatus | undefined;
  readonly initialSession?: EditorSession | undefined;
  readonly pendingImportCleanupRegistry?: PendingImportCleanupRegistry | undefined;
}) {
  const [joyCodeSessionId, setJoyCodeSessionId] = useState(() => {
    const loaded = loadJoyCodeLocalSessionProject(storage, projectId);
    if (loaded.status === 'ready') return loaded.record.activeSessionId;
    if (loaded.status === 'corrupt' && loaded.fallback !== undefined)
      return loaded.fallback.activeSessionId;
    return projectId;
  });
  useEffect(() => {
    const loaded = loadJoyCodeLocalSessionProject(storage, projectId);
    if (loaded.status === 'ready') setJoyCodeSessionId(loaded.record.activeSessionId);
    else if (loaded.status === 'corrupt' && loaded.fallback !== undefined)
      setJoyCodeSessionId(loaded.fallback.activeSessionId);
    else setJoyCodeSessionId(projectId);
  }, [projectId, storage]);
  const joyAgentRunLifecycleRef = useRef<ProjectJoyAgentRunLifecycle | null>(null);
  let joyAgentRunLifecycle = joyAgentRunLifecycleRef.current;
  if (
    joyAgentRunLifecycle === null ||
    joyAgentRunLifecycle.projectId !== projectId ||
    joyAgentRunLifecycle.sessionId !== joyCodeSessionId
  ) {
    joyAgentRunLifecycle = createProjectJoyAgentRunLifecycle(storage, projectId, joyCodeSessionId);
    joyAgentRunLifecycleRef.current = joyAgentRunLifecycle;
  }
  const joyAgentRunController = joyAgentRunLifecycle.controller;
  const joyAgentRunStore = joyAgentRunLifecycle.store;
  useEffect(() => {
    const storageKey = joyAgentRunCheckpointStorageKey(
      projectId,
      joyCodeRunConversationId(joyCodeSessionId),
    );
    const persist = () => {
      try {
        joyAgentRunStore.save(joyAgentRunController.getSnapshot());
        const serialized = joyAgentRunStore.serialize(projectId);
        if (serialized !== undefined) storage.setItem(storageKey, serialized);
      } catch {
        // The run remains live in memory even when optional browser recovery
        // storage is unavailable or the project writer has been released.
      }
    };
    persist();
    const unsubscribe = joyAgentRunController.subscribe(persist);
    return () => {
      const current = joyAgentRunController.getSnapshot().run;
      if (current !== undefined && !isTerminalJoyAgentRunState(current.state)) {
        joyAgentRunController.interrupt(
          new Date().toISOString(),
          'Joy Code run interrupted because its project session closed.',
        );
        void joyAgentEngineClient.cancel(current.scope.runId).catch(() => undefined);
      }
      unsubscribe();
    };
  }, [
    joyAgentEngineClient,
    joyAgentRunController,
    joyAgentRunStore,
    joyCodeSessionId,
    projectId,
    storage,
  ]);
  useEffect(() => {
    appAgentPresenceStore.resetForProjectSwitch(projectId);
    return () => {
      appAgentPresenceStore.resetForProjectSwitch(undefined);
      libraryAudioAudition.stopAll();
    };
  }, [projectId]);
  const [state, setState] = useState<EditorRuntimeState>({ ...EMPTY_EDITOR_STATE, playing: false });
  const [proxyPlayback, setProxyPlayback] = useState(false);
  const proxyPlaybackRef = useRef(proxyPlayback);
  proxyPlaybackRef.current = proxyPlayback;
  const proxyAudioActiveRef = useRef(false);
  const proxyLeaseRef = useRef<{ dispose: () => void } | undefined>(undefined);
  const releaseMonitorProxy = useCallback(() => {
    const lease = proxyLeaseRef.current;
    proxyLeaseRef.current = undefined;
    proxyAudioActiveRef.current = false;
    lease?.dispose();
  }, []);
  const playbackOperationRef = useRef(
    new PlaybackOperationGate<
      | {
          readonly clip: RootTimelineVideoClip;
          readonly mode: LivePlaybackMode;
          readonly video: HTMLVideoElement;
          readonly sourceUrl: string;
        }
      | {
          readonly mode: 'audio-only';
          readonly context: AudioContext;
          readonly contextStart: number;
          readonly playheadUs: number;
          readonly endUs: number;
        }
      | {
          readonly mode: 'silent';
          readonly startMs: number;
          readonly playheadUs: number;
          readonly endUs: number;
        }
      | {
          readonly mode: 'gap';
          readonly startMs: number;
          readonly playheadUs: number;
          readonly endUs: number;
          readonly handoff: 'next-video' | 'program-end';
        }
    >(),
  );
  const monitorLoopRef = useRef(false);
  const scheduledCurveAudio = useRef<{ epoch: number; clipId: string } | undefined>(undefined);
  const canPlayAuthoredRemap = useCallback((clip: RootTimelineVideoClip) => {
    const scheduled = scheduledCurveAudio.current;
    return (
      scheduled?.clipId === clip.id &&
      playbackOperationRef.current.liveMediaEpoch === scheduled.epoch
    );
  }, []);
  /** Shared by Timeline + Dual Lens Time View so clip widths stay one layout. */
  const [timelineViewport, setTimelineViewport] = useState<TimelineViewport>({
    originUs: 0,
    pixelsPerSecond: 20,
  });
  const [timelineTrackFlags, setTimelineTrackFlags] = useState<readonly TimelineTrackView[]>([]);
  const [editTool, setEditTool] = useState<TimelineEditTool>();
  const [timelineAutoFit, setTimelineAutoFit] = useState(true);
  // Header popups and the command palette share one open slot (OB-18): opening one closes the rest.
  const {
    openId: openPopupId,
    open: openPopup,
    close: closePopup,
    toggle: togglePopup,
  } = usePopupManager();
  const paletteOpen = openPopupId === POPUP_IDS.commandPalette;
  const paletteMenu = usePopup(POPUP_IDS.commandPalette);
  const [query, setQuery] = useState('');
  // The palette opens empty every time: its last search is not kept (LTP-064).
  useEffect(() => {
    if (!paletteOpen) setQuery('');
  }, [paletteOpen]);
  const [transcriptionError, setTranscriptionError] = useState<string>();
  const [wordTrimError, setWordTrimError] = useState<string>();
  const transcriptionControllerRef = useRef<AbortController | undefined>(undefined);
  const transcriptAuthorityRef = useRef(
    new Map<string, { session: typeof session; projectId: string; associations: Set<string> }>(),
  );
  const wordTrimBusyRef = useRef(false);
  useEffect(() => {
    transcriptionControllerRef.current?.abort();
    transcriptionControllerRef.current = undefined;
    return () => transcriptionControllerRef.current?.abort();
  }, [projectId]);
  const [exporting, setExporting] = useState(false);
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [normalizeExportLoudness, setNormalizeExportLoudness] = useState(false);
  const [exportVideoFormat, setExportVideoFormat] = useState<'h264' | 'hevc' | 'vp9'>('h264');
  const [exportFrameRateChoice, setExportFrameRateChoice] = useState<'preset' | 'project' | 'ntsc'>(
    'preset',
  );
  const [exportMarkedRange, setExportMarkedRange] = useState(false);
  const [exportSelectedRanges, setExportSelectedRanges] = useState(false);
  const selectionBatchRef = useRef<SelectionExportBatch | undefined>(undefined);
  const [codecVerifierAvailable, setCodecVerifierAvailable] = useState({ hevc: false, vp9: false });
  const [editPlanStatus, setEditPlanStatus] = useState<string>();
  const [savedTitleOpen, setSavedTitleOpen] = useState(false);
  useEffect(() => {
    if (editPlanStatus === undefined) return;
    const timer = window.setTimeout(() => setEditPlanStatus(undefined), 5000);
    return () => window.clearTimeout(timer);
  }, [editPlanStatus]);
  useEffect(() => {
    if (nativeSave?.pairedTitle === undefined) setSavedTitleOpen(false);
  }, [nativeSave?.pairedTitle]);
  const [exportStatus, setExportStatus] = useState<string | undefined>(undefined);
  const [exportProgress, setExportProgress] = useState<number | undefined>(undefined);
  const [droppedImportProgress, setDroppedImportProgress] = useState<
    DroppedImportProgressState | undefined
  >(undefined);
  const droppedImportControllerRef = useRef<AbortController | null>(null);
  const importProgressCoordinator = useMemo(
    () => createImportProgressCoordinator(setDroppedImportProgress),
    [],
  );
  const importProgressCoordinatorRef = useRef(importProgressCoordinator);
  importProgressCoordinatorRef.current = importProgressCoordinator;
  const libraryPlacementControllerRef = useRef<LibraryFolderPlacementController | null>(null);
  const importOwnerRef = useRef({ active: false, epoch: 0 });
  const invalidateMediaImports = useCallback(() => {
    importOwnerRef.current.epoch += 1;
    const activeFile = droppedImportControllerRef.current;
    droppedImportControllerRef.current = null;
    activeFile?.abort();
    libraryPlacementControllerRef.current?.invalidate();
    importProgressCoordinatorRef.current.clearAll();
  }, []);
  const [exportHistory, setExportHistory] = useState<readonly ProjectExportProcessEntry[]>(() =>
    recoverInterruptedProjectExports(storage, projectId),
  );
  const exportHistoryRef = useRef(exportHistory);
  exportHistoryRef.current = exportHistory;
  const operationLedger = useMemo(
    () => new ProjectOperationLedger(storage, projectId),
    [projectId, storage],
  );
  useEffect(() => {
    operationLedger.recoverInterrupted('export');
    operationLedger.recoverUncertain('cloud-audio');
  }, [operationLedger]);
  useEffect(() => {
    const nonDownloadableIds = exportHistory
      .filter(
        (entry) =>
          entry.status === 'interrupted-retryable' || entry.status === 'verification-required',
      )
      .map((entry) => entry.id);
    if (nonDownloadableIds.length === 0) return;
    void exportCachePromise
      .then((cache) => Promise.all(nonDownloadableIds.map((id) => cache.removeVerified(id))))
      .catch(() => undefined);
  }, [exportHistory]);
  const [canvasReframeDefault, setCanvasReframeDefault] = useState<CanvasReframeMode>(() =>
    readCanvasReframePreference(window.localStorage),
  );
  const [pendingCanvasReframe, setPendingCanvasReframe] = useState<
    | {
        readonly kind: 'canvas';
        readonly source: CanvasSize;
        readonly target: CanvasSize;
        readonly width: number;
        readonly height: number;
        readonly label: string;
      }
    | {
        readonly kind: 'preset';
        readonly source: CanvasSize;
        readonly target: CanvasSize;
        readonly presetId: ExportPresetId;
      }
    | undefined
  >(undefined);
  const allowLegacyAudio = initialSession === undefined;
  const [audioState, setAudioStateRaw] = useState<AudioState>(() =>
    initialSession === undefined
      ? loadAudioState(storage, projectId)
      : loadAudioStateFromProject(storage, projectId, initialSession.visualProject, {
          allowLegacy: false,
        }),
  );
  const audioStateRef = useRef<AudioState>(audioState);
  audioStateRef.current = audioState;
  const [audioHydrated, setAudioHydrated] = useState(false);
  const processesMenu = usePopup(POPUP_IDS.recentProcesses);
  const [initialUiPreferences] = useState(() => loadEditorUiPreferences(storage));
  const [processFilter, setProcessFilter] = useState<EditorUiPreferencesV2['processFilter']>(
    initialUiPreferences.processFilter,
  );
  const projectPackageInputRef = useRef<HTMLInputElement | null>(null);
  const formatMenu = usePopup(POPUP_IDS.canvasFormat);
  const [stickerTick, setStickerTick] = useState(0);
  const [agentPolicy, setAgentPolicy] = useState<AgentPolicyPreferences>(() =>
    loadAgentPolicy(storage),
  );
  useEffect(() => {
    saveAgentPolicy(storage, agentPolicy);
  }, [agentPolicy, storage]);
  const [workhorseEffort, setWorkhorseEffort] = useState<AgentReasoningEffort>(() => {
    try {
      const saved = storage.getItem('joy-media.workhorse-effort.v1');
      if (saved === 'off' || saved === 'low' || saved === 'medium' || saved === 'high') {
        return saved;
      }
    } catch {
      /* ignore unavailable storage */
    }
    return 'medium';
  });
  useEffect(() => {
    try {
      storage.setItem('joy-media.workhorse-effort.v1', workhorseEffort);
    } catch {
      /* ignore unavailable storage */
    }
  }, [workhorseEffort, storage]);
  const unifiedWorkhorseSlot = useMemo<DesktopAgentSlot>(
    () => ({
      id: 'workhorse',
      label: 'Workhorse',
      profileId: null,
      profileName: agentConnectionStatus?.provider ?? null,
      profileProvider: agentConnectionStatus?.provider ?? null,
      model: agentConnectionStatus?.modelId ?? null,
      instructions: '',
      settings: { reasoningEffort: workhorseEffort },
      ready: Boolean(agentConnectionStatus?.modelId),
    }),
    [agentConnectionStatus, workhorseEffort],
  );
  const handleWorkhorseEffortCommit = useCallback((next: AgentReasoningEffort): void => {
    setWorkhorseEffort(next);
    if (isDesktopHost()) {
      void saveDesktopAgentSlot('workhorse', { settings: { reasoningEffort: next } }).catch(
        () => undefined,
      );
    }
  }, []);
  const [agentSettingsOpen, setAgentSettingsOpen] = useState(false);
  const [agentSettingsTab, setAgentSettingsTab] = useState<JoyAgentSettingsTab>('models');
  const desktopRuntimeAuthority = useMemo(() => createLiveDesktopRuntimeAuthority(), []);
  const [unifiedSettingsEntry, setUnifiedSettingsEntry] = useState<
    | 'header-settings'
    | 'file-settings'
    | 'keyboard-shortcut'
    | 'agent-settings'
    | 'agent-execution'
    | 'library-gear'
    | 'local-runtimes'
    | 'runtime-whisper'
    | null
  >(null);
  const unifiedSettingsReturnFocusRef = useRef<HTMLElement | null>(null);
  const openUnifiedSettings = useCallback(
    (
      entry:
        | 'header-settings'
        | 'file-settings'
        | 'keyboard-shortcut'
        | 'agent-settings'
        | 'agent-execution'
        | 'library-gear'
        | 'local-runtimes'
        | 'runtime-whisper',
    ) => {
      unifiedSettingsReturnFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setUnifiedSettingsEntry(entry);
    },
    [],
  );
  useEffect(() => {
    const onSettingsShortcut = (event: KeyboardEvent) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key === ','
      ) {
        event.preventDefault();
        openUnifiedSettings('keyboard-shortcut');
      }
    };
    window.addEventListener('keydown', onSettingsShortcut);
    return () => window.removeEventListener('keydown', onSettingsShortcut);
  }, [openUnifiedSettings]);
  // Clip > Speed asks the Inspector to show its Speed tab (a serial makes each request new).
  const [inspectorTabRequest, setInspectorTabRequest] = useState<InspectorTabRequest | null>(null);
  const onInspectorTabRequestApplied = useCallback(
    (serial: number) =>
      setInspectorTabRequest((current) => consumeInspectorTabRequest(current, serial)),
    [],
  );
  const [modelDrawerOpen, setModelDrawerOpen] = useState(false);
  const [assetLibrarySettingsOpen, setAssetLibrarySettingsOpen] = useState(false);
  const [assetLibrarySettingsFocus, setAssetLibrarySettingsFocus] = useState<'folders' | 'stock'>(
    'folders',
  );
  const notifyAssetLibraryChanged = useCallback(
    () => window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT)),
    [],
  );
  const [catalogImageAssets, setCatalogImageAssets] = useState<
    readonly { readonly refId: string; readonly label: string }[]
  >([]);
  // Set while the owner decides what to do about clips whose files are missing (T-R04).
  const [missingExportPrompt, setMissingExportPrompt] = useState<
    | {
        readonly clips: readonly MissingExportClip[];
        readonly fps: number;
        readonly retryEntry: ProjectExportProcessEntry | undefined;
        readonly sourceRange: StudioMarkedRange | undefined;
        readonly owner: MarkedExportOwner;
        readonly batch?: SelectionExportBatch;
        readonly suggestedFilename?: string;
      }
    | undefined
  >(undefined);
  // Raised by the export dialog's Relink; the Assets panel opens its Review dialog and clears it.
  const [missingReviewRequested, setMissingReviewRequested] = useState(false);
  const [missingReviewTargetAssetId, setMissingReviewTargetAssetId] = useState<
    string | undefined
  >();
  const [isMaximized, setIsMaximized] = useState(false);
  useEffect(() => {
    if (!isDesktopHost()) return;
    const updateMaximized = () => {
      void isDesktopWindowMaximized()
        .then(setIsMaximized)
        .catch(() => {});
    };
    updateMaximized();
    window.addEventListener('resize', updateMaximized);
    return () => {
      window.removeEventListener('resize', updateMaximized);
    };
  }, []);
  const [agentPanelCommand, setAgentPanelCommand] = useState<AgentPanelCommand>();
  const [followedAgentRunId, setFollowedAgentRunId] = useState<string>();
  const followedAgentRunIdRef = useRef(followedAgentRunId);
  followedAgentRunIdRef.current = followedAgentRunId;
  const pendingWorkbenchFollow = useRef<
    { target: JoyAgentTarget; runId: string; request: DestinationRequest } | undefined
  >(undefined);
  const [followRetryVersion, setFollowRetryVersion] = useState(0);
  const workbenchFocusRequest = useRef(0);
  const workbenchHandoffUntil = useRef(0);
  const pendingPanelFocusCycleRef = useRef<
    | {
        readonly request: number;
        readonly reverse: boolean;
        readonly closingPopupId: string;
      }
    | undefined
  >(undefined);
  const workbenchPopupRef = useRef(openPopupId);
  workbenchPopupRef.current = openPopupId;

  const toggleFollowAgentTarget = useCallback(() => {
    const { runId, status } = appAgentPresenceStore.getState();
    if (
      runId === undefined ||
      status === 'completed' ||
      status === 'failed' ||
      status === 'cancelled'
    ) {
      return;
    }
    setFollowedAgentRunId((current) => (current === runId ? undefined : runId));
  }, []);
  const clearFollowAgentTarget = useCallback((runId: string) => {
    setFollowedAgentRunId((current) => (current === runId ? undefined : current));
  }, []);
  // Creative Brief is a read-only task on the same page-session Worker. There
  // is no second server consent or cloud-planner opt-in state.
  const creativeBriefOptedIn =
    agentConnectionStatus?.capability === 'tool-loop' ||
    agentConnectionStatus?.capability === 'plan-only';
  const [toasts, setToasts] = useState<
    readonly {
      id: string;
      message: string;
      kind: 'info' | 'success' | 'error';
      action?: ToastAction;
    }[]
  >([]);
  const [keyboardShortcutsOpen, setKeyboardShortcutsOpen] = useState(false);
  useEffect(() => {
    if (!keyboardShortcutsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      setKeyboardShortcutsOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [keyboardShortcutsOpen]);
  const [shortcutOverrides, setShortcutOverrides] = useState<ShortcutOverrides>(() => {
    try {
      return parseShortcutOverrides(localStorage.getItem(SHORTCUT_STORAGE_KEY));
    } catch {
      return {};
    }
  });
  const changeShortcutOverrides = (next: ShortcutOverrides) => {
    setShortcutOverrides(next);
    try {
      localStorage.setItem(SHORTCUT_STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* Storage may be unavailable. */
    }
  };
  const shellDirection = 'ltr';
  // The editor's portals are attached to body. Keep their reading direction
  // aligned while mounted, but leave document language and project content alone.
  useLayoutEffect(() => {
    const root = document.documentElement;
    const previous = root.getAttribute('dir');
    root.setAttribute('dir', shellDirection);
    return () => {
      if (root.getAttribute('dir') !== shellDirection) return;
      if (previous === null) root.removeAttribute('dir');
      else root.setAttribute('dir', previous);
    };
  }, [shellDirection]);
  // The timeline snapping switch is a per-profile view preference (see ui-preferences.ts).
  const [snapping, setSnapping] = useState(initialUiPreferences.timelineSnapping !== false);
  const snappingRef = useRef(snapping);
  snappingRef.current = snapping;
  // A dialog that opens closes every header popup and the palette (OB-18).
  const dockFocusDialogOpen =
    keyboardShortcutsOpen ||
    agentSettingsOpen ||
    modelDrawerOpen ||
    assetLibrarySettingsOpen ||
    exportDialogOpen ||
    unifiedSettingsEntry !== null;
  const dockFocusDialogRef = useRef(dockFocusDialogOpen);
  dockFocusDialogRef.current = dockFocusDialogOpen;
  useLayoutEffect(() => {
    if (dockFocusDialogOpen) {
      pendingPanelFocusCycleRef.current = undefined;
      workbenchFocusRequest.current += 1;
    }
  }, [dockFocusDialogOpen]);
  usePopupsClosedWhile(dockFocusDialogOpen);
  const [viewMode, setViewMode] = useState<EditorViewMode>(initialUiPreferences.viewMode);
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const [workspacePreset, setWorkspacePreset] = useState<WorkspacePresetId>(
    initialUiPreferences.workspacePreset,
  );
  const workspacePresetRef = useRef(workspacePreset);
  workspacePresetRef.current = workspacePreset;
  const [createTool, setCreateTool] = useState<FeatureToolId>('media');
  useEffect(() => {
    if (!isDesktopHost() || createTool !== 'generate') return;
    let cancelled = false;
    const loadCatalogImages = () => {
      const useCompactImageRefs = hasDesktopAssetLibraryQueryBridge();
      void queryDesktopAssetLibrary({ kind: 'image', mode: 'image-ref' })
        .then((result) => {
          if (cancelled || !Array.isArray(result.items)) return;
          const next = result.items.flatMap((candidate) => {
            if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
              return [];
            }
            if (useCompactImageRefs) {
              const record = candidate as Record<string, unknown>;
              const keys = Object.keys(record);
              if (
                keys.length === 2 &&
                typeof record['id'] === 'string' &&
                LIBRARY_CATALOG_ASSET_ID_PATTERN.test(record['id']) &&
                typeof record['displayName'] === 'string'
              ) {
                return [{ refId: record['id'], label: record['displayName'] }];
              }
            }
            if (!isPlaceableCatalogBrowserAsset(candidate) || candidate.kind !== 'image') {
              return [];
            }
            return [{ refId: candidate.id, label: candidate.displayName }];
          });
          setCatalogImageAssets(next);
        })
        .catch(() => undefined);
    };
    loadCatalogImages();
    window.addEventListener(ASSET_LIBRARY_CHANGED_EVENT, loadCatalogImages);
    return () => {
      cancelled = true;
      window.removeEventListener(ASSET_LIBRARY_CHANGED_EVENT, loadCatalogImages);
    };
  }, [createTool]);
  const [enhanceTool, setEnhanceTool] = useState<FeatureToolId>(
    initialUiPreferences.workspacePreset === 'enhance' ? 'motion' : 'effects',
  );
  useEffect(() => {
    return () => {
      stickerImageCache.clear();
    };
  }, []);
  const lastExportRef = useRef<{ readonly entryId: string; readonly url: string } | null>(null);
  const exportUrlRetentionRef = useRef<ReturnType<typeof createExportUrlRetention> | null>(null);
  if (exportUrlRetentionRef.current === null) {
    exportUrlRetentionRef.current = createExportUrlRetention(
      () => lastExportRef.current?.url ?? null,
      BROWSER_DOWNLOAD_URL_RETENTION_MS,
    );
  }
  const exportAbortRef = useRef<AbortController | null>(null);
  const exportInFlightRef = useRef(false);
  const exportToastTimerRef = useRef<number | undefined>(undefined);
  const toastTimersRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const toastTimers = toastTimersRef.current;
    return () => {
      window.clearTimeout(exportToastTimerRef.current);
      for (const timer of toastTimers.values()) window.clearTimeout(timer);
      toastTimers.clear();
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
      exportUrlRetentionRef.current?.dispose();
    };
  }, []);
  const showToast = useCallback(
    (message: string, kind: 'info' | 'success' | 'error' = 'info', action?: ToastAction) => {
      const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [
        ...prev,
        { id, message, kind, ...(action === undefined ? {} : { action }) },
      ]);
      const timer = window.setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((prev) => prev.filter((toast) => toast.id !== id));
      }, 4000);
      toastTimersRef.current.set(id, timer);
    },
    [],
  );
  useEffect(() => {
    if (projectPackageNotice === undefined) return;
    showToast(
      projectPackageNotice.message,
      projectPackageNotice.message.startsWith('Project import failed:') ? 'error' : 'success',
    );
    onProjectPackageNoticeShown(projectPackageNotice);
  }, [projectPackageNotice, showToast, onProjectPackageNoticeShown]);
  useEffect(() => {
    if (lastExportRef.current !== null) return;
    const entry = exportHistory.find(
      (candidate) => candidate.status === 'completed' && candidate.nativeCacheUnavailable !== true,
    );
    if (entry?.status !== 'completed') return;
    let cancelled = false;
    void exportCachePromise
      .then((cache) => cache.get(entry.id))
      .then(async (blob) => {
        if (cancelled || lastExportRef.current !== null) return;
        const valid =
          blob !== undefined &&
          blob.size === entry.totalBytes &&
          (await sha256Hex(new Uint8Array(await blob.arrayBuffer()))) === entry.sha256;
        if (!valid) {
          await exportCachePromise
            .then((cache) => cache.removeVerified(entry.id))
            .catch(() => undefined);
          setExportHistory((current) => {
            const next = current.map((candidate): ProjectExportProcessEntry =>
              candidate.id === entry.id && candidate.status === 'completed'
                ? markCompletedExportCacheUnavailable(candidate)
                : candidate,
            );
            saveProjectExportHistory(storage, projectId, next);
            exportHistoryRef.current = next;
            return next;
          });
          return;
        }
        // The digest awaits; if the workspace unmounted (retention disposed) or
        // another path published an export meanwhile, creating a URL now would leak.
        if (cancelled || lastExportRef.current !== null) return;
        lastExportRef.current = { entryId: entry.id, url: URL.createObjectURL(blob!) };
        setExportHistory((current) => [...current]);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [exportHistory, projectId, storage]);
  useEffect(() => {
    updateEditorUiPreferences(storage, (current) => ({
      ...current,
      processFilter,
    }));
  }, [processFilter, storage]);
  const [previewVideoFrame, setPreviewVideoFrame] = useState<DecodedPreviewFrame | undefined>(
    undefined,
  );
  const previewVideoFrameRef = useRef<DecodedPreviewFrame | undefined>(previewVideoFrame);
  previewVideoFrameRef.current = previewVideoFrame;
  const [previewVideoFrames, setPreviewVideoFrames] = useState<readonly DecodedPreviewFrame[]>([]);
  const previewVideoFramesRef = useRef<readonly DecodedPreviewFrame[]>(previewVideoFrames);
  previewVideoFramesRef.current = previewVideoFrames;
  const previewOverlayPoolRef = useRef<PreviewVideoOverlayPool | null>(null);
  if (previewOverlayPoolRef.current === null) {
    previewOverlayPoolRef.current = new PreviewVideoOverlayPool();
  }
  const [, setRevision] = useState(0);
  const [pluginHost] = useState(() => createEditorPluginHost(storage));
  const [pluginRevision, setPluginRevision] = useState(0);
  const sessionRef = useRef<EditorSession | null>(initialSession ?? null);
  const remoteDocumentHydrationRef = useRef<Set<string>>(new Set());
  const remoteDocumentHydrationFailuresRef = useRef<Map<string, number>>(new Map());
  const controlPlaneProjectEnsureFailuresRef = useRef<Map<string, number>>(new Map());
  const [controlPlaneProjectEnsureRetry, setControlPlaneProjectEnsureRetry] = useState(0);
  const [remoteDocumentBootstrapProjectId, setRemoteDocumentBootstrapProjectId] = useState<
    string | undefined
  >(undefined);
  const [remoteDocumentBootstrapRetry, setRemoteDocumentBootstrapRetry] = useState(0);
  const remoteDocumentAutosyncRef = useRef<ProjectDocumentAutosync | null>(null);
  useEffect(() => {
    const autosync = new ProjectDocumentAutosync({
      storage,
      syncProjectDocument: (controlPlaneProjectId, params) =>
        mediaControlPlaneClient.syncProjectDocument(controlPlaneProjectId, params),
      isDocumentMissing: (error) =>
        error instanceof BrowserControlPlaneRequestError &&
        error.code === 'PROJECT_DOCUMENT_NOT_FOUND',
      onResult: (result) => {
        if (result.kind === 'conflict') {
          showToast(
            'The project changed elsewhere. Your local edits were kept; reload the project before saving again.',
            'error',
          );
        } else if (result.kind === 'request-failure') {
          showToast(
            `Saving the project failed; retrying in ${Math.ceil(result.retryDelayMs / 1000)}s. Local edits are safe in this browser.`,
            'error',
          );
        }
      },
    });
    remoteDocumentAutosyncRef.current = autosync;
    return () => {
      autosync.stop();
      if (remoteDocumentAutosyncRef.current === autosync) remoteDocumentAutosyncRef.current = null;
    };
  }, [storage, showToast]);
  const dockviewApiRef = useRef<DockviewApi | null>(null);
  const dockviewDisposablesRef = useRef<Array<{ dispose(): void }>>([]);
  const playbackSnapshotRef = useRef<PlaybackDiagnosticsSnapshot | undefined>(undefined);
  const [joyCodeVisible, setJoyCodeVisible] = useState(false);
  const joyCodeLauncherRef = useRef<HTMLElement | null>(null);
  const joyCodeToggleRef = useRef<HTMLButtonElement | null>(null);
  const applyingDockLayoutRef = useRef(false);
  const dockviewComponentsRef = useRef<{ readonly 'editor-panel': typeof Panel } | null>(null);
  const scheduler = useRef(new PlaybackScheduler());
  const playbackDiagnostics = useRef(new PlaybackDiagnosticsSession());
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const replacementAudioRef = useRef<HTMLAudioElement | null>(null);
  const lastVideoRef = useRef<HTMLVideoElement | null>(null);
  const lastReplacementAudioRef = useRef<HTMLAudioElement | null>(null);
  const activeMediaConsumersRef = useRef(new Set<MediaObjectUrlConsumer>());
  const playbackVideoRef = useCallback((element: HTMLVideoElement | null): void => {
    videoRef.current = element;
    if (element !== null) lastVideoRef.current = element;
  }, []);
  const playbackAudioRef = useCallback((element: HTMLAudioElement | null): void => {
    replacementAudioRef.current = element;
    if (element !== null) lastReplacementAudioRef.current = element;
  }, []);
  const decoderRef = useRef<HtmlMediaDecoder | null>(null);
  const clockRef = useRef<MediaClock | null>(null);
  // Decoder setup is declared after the playback capture effect. Bump this
  // token whenever fresh refs are installed so an active playback effect that
  // previously observed null refs is reattached in the following render.
  const [mediaReadyRevision, setMediaReadyRevision] = useState(0);
  /** Last decoded RGBA per timeline clip id — feeds dual-texture transitions. */
  const clipFrameCacheRef = useRef<Map<string, ImageDataLike>>(new Map());
  const clipFrameCacheBytesRef = useRef(0);
  const partnerStillSourceUrlRef = useRef<Map<string, string>>(new Map());
  const [clipFrameTick, setClipFrameTick] = useState(0);
  const partnerVideoRef = useRef<HTMLVideoElement | null>(null);
  const partnerDecoderRef = useRef<HtmlMediaDecoder | null>(null);
  const partnerCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const [previewAudioGraphReady, setPreviewAudioGraphReady] = useState(false);
  const previewMixBusRef = useRef<GainNode | null>(null);
  const previewOutputRef = useRef<GainNode | null>(null);
  const previewMasterLimiterRef = useRef<PreviewMasterLimiter | null>(null);
  const previewLimiterSettingRef = useRef<AudioState['buses'][number]['masterLimiter']>(undefined);
  const [previewLimiterStatus, setPreviewLimiterStatus] =
    useState<PreviewLimiterStatus>('disabled');
  const audioLaneMonitorRef = useRef<AudioLaneMonitor | null>(null);
  if (audioLaneMonitorRef.current === null) audioLaneMonitorRef.current = new AudioLaneMonitor();
  const previewAudioSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const replacementAudioSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const previewGainNodeRef = useRef<GainNode | null>(null);
  const previewPanNodeRef = useRef<StereoPannerNode | null>(null);
  // Tap for the Monitor's level meter (T-M10) and post-master stereo meter (5D-01/5D-02).
  const previewMeterAnalyserRef = useRef<AnalyserNode | null>(null);
  const previewStereoMeterTapRef = useRef<PreviewStereoMeterTap | null>(null);
  const readPreviewMeterAnalyser = useCallback(() => previewMeterAnalyserRef.current, []);
  const readMasterMeterSnapshot = useCallback(
    () => previewStereoMeterTapRef.current?.sample() ?? null,
    [],
  );
  const resetMasterMeterOverload = useCallback(() => {
    previewStereoMeterTapRef.current?.resetOverload();
    previewMasterLimiterRef.current?.resetMeter();
  }, []);
  const readAudioTrackAnalyser = useCallback(
    (compositionId: string, trackId: string) =>
      audioLaneMonitorRef.current?.readTrackAnalyser(compositionId, trackId),
    [],
  );
  const readAudioLaneAnalyser = useCallback(
    (clipId: string) => audioLaneMonitorRef.current?.readClipAnalyser(clipId),
    [],
  );
  const replacementGainNodeRef = useRef<GainNode | null>(null);
  const replacementPanNodeRef = useRef<StereoPannerNode | null>(null);
  const previewAudioDisposeTimerRef = useRef<number | undefined>(undefined);
  const previewResourcePrefixRef = useRef(
    `${projectId}:${crypto.randomUUID?.() ?? Date.now().toString(36)}`,
  );

  const ensurePreviewAudioGraph = useCallback(() => {
    const video = videoRef.current;
    const replacementAudio = replacementAudioRef.current;
    if (!video || !replacementAudio) return;
    let audioContext = audioContextRef.current;
    const initialize = audioContext === null;
    if (audioContext === null) {
      audioContext = new AudioContext();
      audioContextRef.current = audioContext;
      recordPreviewResourceCreated('audio-context', `${previewResourcePrefixRef.current}:audio`);
    }
    if (previewOutputRef.current === null) {
      const tap = createPreviewStereoMeteredOutput(audioContext);
      previewStereoMeterTapRef.current = tap;
      previewMeterAnalyserRef.current = tap.leftAnalyser;
      previewOutputRef.current = tap.output;
    }
    if (previewMixBusRef.current === null)
      previewMixBusRef.current = createPreviewMixBus(audioContext, previewOutputRef.current);
    const mixBus = previewMixBusRef.current;
    if (previewMasterLimiterRef.current === null) {
      previewMasterLimiterRef.current = new PreviewMasterLimiter(
        audioContext,
        mixBus,
        masterLimiterWorkletUrl,
        setPreviewLimiterStatus,
        undefined,
        previewOutputRef.current,
      );
      previewMasterLimiterRef.current.set(previewLimiterSettingRef.current);
      previewMasterLimiterRef.current.setMeterReportListener(
        (report) => previewStereoMeterTapRef.current?.ingestWorkletReport(report),
        4,
      );
    }
    if (previewAudioSourceRef.current === null) {
      previewAudioSourceRef.current = audioContext.createMediaElementSource(video);
      previewGainNodeRef.current = audioContext.createGain();
      previewPanNodeRef.current = audioContext.createStereoPanner();
      previewAudioSourceRef.current
        .connect(previewGainNodeRef.current)
        .connect(previewPanNodeRef.current);
      connectPreviewMixSource(previewPanNodeRef.current, mixBus);
    }
    if (replacementAudioSourceRef.current === null) {
      replacementAudioSourceRef.current = audioContext.createMediaElementSource(replacementAudio);
      replacementGainNodeRef.current = audioContext.createGain();
      replacementPanNodeRef.current = audioContext.createStereoPanner();
      replacementAudioSourceRef.current
        .connect(replacementGainNodeRef.current)
        .connect(replacementPanNodeRef.current);
      connectPreviewMixSource(replacementPanNodeRef.current, mixBus);
    }
    if (initialize) setPreviewAudioGraphReady(true);
  }, []);
  const disposePreviewAudioGraph = useCallback(() => {
    audioLaneMonitorRef.current?.dispose();
    previewAudioSourceRef.current?.disconnect();
    replacementAudioSourceRef.current?.disconnect();
    previewGainNodeRef.current?.disconnect();
    replacementGainNodeRef.current?.disconnect();
    previewPanNodeRef.current?.disconnect();
    replacementPanNodeRef.current?.disconnect();
    previewMasterLimiterRef.current?.dispose();
    previewMasterLimiterRef.current = null;
    previewMixBusRef.current?.disconnect();
    previewMixBusRef.current = null;
    previewOutputRef.current?.disconnect();
    previewOutputRef.current = null;
    previewStereoMeterTapRef.current?.dispose();
    previewStereoMeterTapRef.current = null;
    previewMeterAnalyserRef.current?.disconnect();
    previewMeterAnalyserRef.current = null;
    const audioContext = audioContextRef.current;
    audioContextRef.current = null;
    previewAudioSourceRef.current = null;
    replacementAudioSourceRef.current = null;
    previewGainNodeRef.current = null;
    replacementGainNodeRef.current = null;
    previewPanNodeRef.current = null;
    replacementPanNodeRef.current = null;
    if (audioContext !== null && audioContext.state !== 'closed')
      void audioContext.close().catch(() => undefined);
    recordPreviewResourceReleased('audio-context', `${previewResourcePrefixRef.current}:audio`);
  }, []);
  useEffect(() => {
    if (previewAudioDisposeTimerRef.current !== undefined) {
      window.clearTimeout(previewAudioDisposeTimerRef.current);
      previewAudioDisposeTimerRef.current = undefined;
    }
    return () => {
      // React StrictMode intentionally tears effects down and recreates them
      // while preserving the same media elements. A MediaElementSource can
      // only ever be created once for an element, even after its AudioContext
      // closes, so defer disposal long enough for the matching setup to cancel
      // it. A genuine unmount has no matching setup and still closes the graph.
      previewAudioDisposeTimerRef.current = window.setTimeout(() => {
        previewAudioDisposeTimerRef.current = undefined;
        disposePreviewAudioGraph();
      }, 0);
    };
  }, [disposePreviewAudioGraph]);

  useEffect(() => {
    // Native audio-device setup can block. Start it in its own task after the
    // workspace commit; playback can still initialize the same graph on demand.
    const warmup = window.setTimeout(ensurePreviewAudioGraph, 0);
    return () => window.clearTimeout(warmup);
  }, [ensurePreviewAudioGraph]);

  const masterLimiter = (audioState.buses.find((bus) => bus.id === 'master') ?? audioState.buses[0])
    ?.masterLimiter;
  const limiterEnabled = masterLimiter?.enabled === true;
  const limiterCeiling = masterLimiter?.ceiling;
  const limiterReleaseUs = masterLimiter?.releaseUs;
  useLayoutEffect(() => {
    const setting = limiterEnabled
      ? { enabled: true, ceiling: limiterCeiling ?? NaN, releaseUs: limiterReleaseUs ?? NaN }
      : undefined;
    previewLimiterSettingRef.current = setting;
    const limiter = previewMasterLimiterRef.current;
    if (limiter === null) return;
    limiter.set(setting);
    return () => limiter.cancel();
  }, [projectId, limiterEnabled, limiterCeiling, limiterReleaseUs]);

  if (sessionRef.current === null) {
    const entry = getCatalogProject(storage, projectId);
    if (entry === undefined) throw new Error(`unknown project "${projectId}"`);
    const seeds = seedsForCatalogEntry(entry);
    sessionRef.current = new EditorSession(storage, seeds.timeline, seeds.visual, {}, writer);
    // A sample project's media is copied into this profile's original cache on first open, so it
    // shows as present and exports (T-R01). Only the cache is written; a failure does not stop the
    // editor. The missing-media list waits for this copy, so no sample entry shows even briefly.
    const sampleAssetIds = [
      ...Object.keys(seeds.visual.assets),
      ...Object.keys((seeds.timeline as { assets?: Record<string, unknown> }).assets ?? {}),
    ];
    sampleMediaCopies.set(
      sessionRef.current,
      originalAssetCachePromise
        .then((cache) => registerSampleMedia(sampleAssetIds, { cache, fetchFile: fetchSampleBlob }))
        .catch(() => undefined),
    );
  }
  const session = sessionRef.current;
  useLayoutEffect(() => mountTimelineMediaCache(session.timelineMediaCacheScope), [session]);
  const [initialJoyCodeAttachmentOwner] = useState<JoyCodeAttachmentOwner>(() => {
    const loaded = loadJoyCodeLocalSessionProject(storage, session.timelineProject.id);
    const record =
      loaded.status === 'ready'
        ? loaded.record
        : loaded.status === 'corrupt'
          ? loaded.fallback
          : undefined;
    return {
      projectId,
      sessionId:
        record?.activeSessionId ??
        joyCodeLastSessionByProject.current.get(projectId) ??
        globalThis.crypto?.randomUUID?.() ??
        `session-${Date.now()}`,
    };
  });
  const [joyCodeAttachmentOwner, setJoyCodeAttachmentOwnerState] = useState<
    JoyCodeAttachmentOwner | undefined
  >(initialJoyCodeAttachmentOwner);
  const setJoyCodeAttachmentOwner = useCallback((next: JoyCodeAttachmentOwner | undefined) => {
    setJoyCodeAttachmentOwnerState((previous) => retainAttachmentOwner(previous, next));
  }, []);
  useLayoutEffect(() => {
    if (joyCodeAttachmentOwner !== undefined)
      joyCodeLastSessionByProject.current.set(
        joyCodeAttachmentOwner.projectId,
        joyCodeAttachmentOwner.sessionId,
      );
  }, [joyCodeAttachmentOwner, joyCodeLastSessionByProject]);
  const importOwnerIsCurrent = () => {
    if (!importOwnerRef.current.active || sessionRef.current !== session) return false;
    try {
      writer.assertActive();
      const entry = getCatalogProject(storage, projectId);
      return (
        loadActiveProjectId(storage) === projectId &&
        entry?.trashedAt === undefined &&
        entry?.timelineProjectId === session.timelineProject.id &&
        entry.visualProjectId === session.visualProject.id
      );
    } catch {
      return false;
    }
  };
  const persistFolderPublication = createFolderPublicationPersister({
    operationLedger,
    getRevision: () => session.historyCursorSequence,
    assertWriterActive: () => writer.assertActive(),
    pendingRecords: pendingFolderPublicationRecords,
  });
  const retainImportFailure = (error: unknown, displayName?: string) => {
    const detail = error instanceof Error ? error.message : String(error);
    // These are adapter outcome messages, not arbitrary filenames. Retain only
    // actual publication uncertainty or reported retained originals.
    const retained =
      /^(?:Import cancelled|Project changed) after folder publication; verified original (folder-import-[a-f0-9]{32}) retained without attaching(; staging cleanup pending)?$/u.exec(
        detail,
      );
    // The preload preserves the reviewed native ticket service's error text.
    // Keep exact known messages, including admission/cleanup uncertainty, so
    // the native import identity is not lost in a renderer-only receipt record.
    const uncertain =
      /^Folder publication (?:receipt unconfirmed; reconcile before retrying|unconfirmed for (folder-import-[a-f0-9]{32}); reconcile before retrying(?:, do not use the shared library)?)$/u.exec(
        detail,
      );
    const nativeUncertain =
      /^Folder (?:import admission and staging cleanup unconfirmed|import admission refused or unconfirmed|import could not be confirmed|staging cleanup unconfirmed) for (folder-import-[a-f0-9]{32})(?:; (?:reconcile before retrying|no shared library fallback))?$/u.exec(
        detail,
      );
    if (retained === null && uncertain === null && nativeUncertain === null) return detail;
    const assetId = retained?.[1] ?? uncertain?.[1] ?? nativeUncertain?.[1];
    if (assetId !== undefined) {
      const key = JSON.stringify([projectId, 'confirmed', assetId]);
      if (pendingFolderPublicationRecords.has(key)) return detail;
      try {
        const confirmed = operationLedger.get('folder-publication:confirmed:' + assetId);
        if (confirmed?.resultRef !== undefined) return detail;
      } catch {
        // Still preserve reported identity in the buffer if storage is unavailable.
      }
    }
    persistFolderPublication({
      kind: retained !== null ? 'reported-retained' : 'unresolved',
      projectId,
      receiptId: assetId ?? 'unidentified-' + crypto.randomUUID(),
      ...(assetId === undefined ? {} : { assetId }),
      ...(displayName === undefined ? {} : { displayName }),
      detail,
      ...(retained?.[2] === undefined ? {} : { cleanupWarning: true }),
    });
    return detail;
  };
  useLayoutEffect(() => {
    const owner = importOwnerRef.current;
    owner.active = true;
    return () => {
      owner.active = false;
      invalidateMediaImports();
    };
  }, [invalidateMediaImports, projectId, session, writer]);
  // Flush only records belonging to this reopened project, through its current writer.
  useEffect(() => {
    for (const { record, attached } of pendingFolderPublicationRecords.values()) {
      if (record.projectId === projectId) {
        // Persistence failures remain in the buffer, and are not reported as saved.
        try {
          writer.assertActive();
          writeFolderPublicationToLedger(
            operationLedger,
            record,
            session.historyCursorSequence,
            attached,
          );
          pendingFolderPublicationRecords.delete(retainedFolderPublicationKey(record));
        } catch {
          /* guarded storage is unavailable; preserve the metadata buffer */
        }
      }
    }
  }, [operationLedger, projectId, session, writer]);
  const isSpeechReferenceScopeActive = useSpeechReferenceScope(projectId, session);
  const loadSpeechLibraryReferences = useCallback(async () => {
    if (!isDesktopHost()) return [];
    const result = await queryDesktopAssetLibrary({ kind: 'audio', mode: 'speech-ref' });
    return listSpeechLibraryReferences({ assets: result.items });
  }, []);
  const readProjectAudio = useCallback(
    () =>
      loadAudioStateFromProject(storage, projectId, session.visualProject, {
        allowLegacy: allowLegacyAudio,
      }),
    [allowLegacyAudio, projectId, session, storage],
  );
  const requestNativeSave = nativeSave?.requestSave;
  const flushNativeSave = nativeSave?.flushSave;
  const [saveSettledNonce, setSaveSettledNonce] = useState(0);
  useEffect(() => {
    if (flushNativeSave !== undefined) {
      let cancelled = false;
      void flushNativeSave().finally(() => {
        if (!cancelled) setSaveSettledNonce((current) => current + 1);
      });
      return () => {
        cancelled = true;
      };
    }
    requestNativeSave?.();
    return undefined;
  }, [flushNativeSave, requestNativeSave, session.projectRevisionId]);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [savingProjectTitle, setSavingProjectTitle] = useState(false);
  const activeProjectTitleIdRef = useRef(projectId);
  activeProjectTitleIdRef.current = projectId;
  const initialRevisionSnapshotRef = useRef({
    confirmedRevision: nativeSave?.confirmedRevision,
    projectRevisionId: session.projectRevisionId,
  });
  initialRevisionSnapshotRef.current = {
    confirmedRevision: nativeSave?.confirmedRevision,
    projectRevisionId: session.projectRevisionId,
  };
  const lastConfirmedRevisionByProjectRef = useRef<{
    projectId: string;
    confirmedRevision: string | undefined;
    projectRevisionId: string;
  }>({
    projectId,
    confirmedRevision: nativeSave?.confirmedRevision,
    projectRevisionId: session.projectRevisionId,
  });
  useEffect(() => {
    setHasUnsavedChanges(false);
    setSavingProjectTitle(false);
    lastConfirmedRevisionByProjectRef.current = {
      projectId,
      confirmedRevision: initialRevisionSnapshotRef.current.confirmedRevision,
      projectRevisionId: initialRevisionSnapshotRef.current.projectRevisionId,
    };
  }, [projectId]);
  const nativeConfirmedRevision = nativeSave?.confirmedRevision;
  const nativeMatchesSavedDraft = nativeSave?.matchesSavedDraft;
  const nativeSaveHasNotice =
    nativeSave?.notice !== undefined || nativeSave?.recoveryHint !== undefined;
  const currentProjectRevisionId = session.projectRevisionId;
  useEffect(() => {
    if (nativeSave === undefined) {
      setHasUnsavedChanges(false);
      return;
    }
    if (nativeSaveHasNotice) {
      setHasUnsavedChanges(true);
      return;
    }
    const previous = lastConfirmedRevisionByProjectRef.current;
    if (nativeMatchesSavedDraft !== undefined && nativeConfirmedRevision !== undefined) {
      let cancelled = false;
      if (
        previous.projectId === projectId &&
        previous.projectRevisionId !== currentProjectRevisionId
      ) {
        setHasUnsavedChanges(true);
      }
      void nativeMatchesSavedDraft(nativeConfirmedRevision, () =>
        readCompleteEditorSessionBundle(session),
      )
        .then((matches) => {
          if (cancelled || activeProjectTitleIdRef.current !== projectId) return;
          if (matches) {
            lastConfirmedRevisionByProjectRef.current = {
              projectId,
              confirmedRevision: nativeConfirmedRevision,
              projectRevisionId: currentProjectRevisionId,
            };
          }
          setHasUnsavedChanges(!matches);
        })
        .catch(() => {
          if (!cancelled && activeProjectTitleIdRef.current === projectId) {
            setHasUnsavedChanges(true);
          }
        });
      return () => {
        cancelled = true;
      };
    }
    if (
      previous.projectId !== projectId ||
      previous.confirmedRevision !== nativeConfirmedRevision
    ) {
      lastConfirmedRevisionByProjectRef.current = {
        projectId,
        confirmedRevision: nativeConfirmedRevision,
        projectRevisionId: currentProjectRevisionId,
      };
      setHasUnsavedChanges(false);
      return;
    }
    setHasUnsavedChanges(previous.projectRevisionId !== currentProjectRevisionId);
  }, [
    currentProjectRevisionId,
    nativeConfirmedRevision,
    nativeMatchesSavedDraft,
    nativeSave,
    nativeSaveHasNotice,
    projectId,
    saveSettledNonce,
    session,
  ]);
  const handleInlineProjectRename = useCallback(
    async (nextTitle: string) => {
      const ownerProjectId = projectId;
      setSavingProjectTitle(true);
      try {
        writer.assertActive();
        const entry = getCatalogProject(storage, ownerProjectId);
        if (entry !== undefined) {
          renameLocalProject(storage, entry, nextTitle, session);
        } else {
          const cleanTitle = nextTitle.trim();
          if (cleanTitle.length === 0) return;
          session.renameProjectTitle(cleanTitle);
        }
        if (activeProjectTitleIdRef.current !== ownerProjectId) return;
        setRevision((current) => current + 1);
        nativeSave?.requestSave();
        if (nativeSave?.flushSave !== undefined) {
          await nativeSave.flushSave();
        }
      } catch (error) {
        if (activeProjectTitleIdRef.current === ownerProjectId) {
          showToast(
            error instanceof Error ? error.message : 'Unable to rename the project.',
            'error',
          );
        }
        throw error;
      } finally {
        if (activeProjectTitleIdRef.current === ownerProjectId) {
          setSavingProjectTitle(false);
        }
      }
    },
    [nativeSave, projectId, session, showToast, storage, writer],
  );
  const nativeApprovalRequired = nativeSave !== undefined;
  const [nativeApprovalHost, setNativeApprovalHost] = useState<AgentPanelNativeApproval['host']>();
  useEffect(() => {
    const bridge = window.joyDesktop;
    if (
      !nativeApprovalRequired ||
      !bridge?.channels?.includes('desktop.media.project.head.commit-approved') ||
      !bridge.channels.includes('desktop.media.project.head.receipt') ||
      !bridge.channels.includes('desktop.media.project.head.retire-approved')
    )
      return;
    const entry = getCatalogProject(storage, projectId);
    if (entry === undefined) return;
    let active = true;
    const isCurrent = () => {
      writer.assertActive();
      return (
        active &&
        session.timelineProject.id === entry.timelineProjectId &&
        session.visualProject.id === entry.visualProjectId
      );
    };
    void Promise.all([
      import('./desktop-joy-code-native-approval-host.js'),
      import('./project-head-client.js'),
      import('./native-approved-project-head-client.js'),
    ])
      .then(async ([hosts, scopes, clients]) => {
        if (!isCurrent()) return;
        const heads = new scopes.ProjectHeadClient({
          transport: scopes.createDesktopProjectHeadTransport(bridge),
          store: new scopes.IndexedDbPendingProjectHeadStore(),
        });
        const approved = clients.createDesktopNativeApprovedProjectHeadClient(bridge);
        setNativeApprovalHost(
          hosts.createDesktopJoyCodeNativeApprovalHost({
            entry,
            session,
            writer,
            native: {
              get: (id) => heads.get(id),
              submit: (request, canDispatch, stop) => approved.submit(request, canDispatch, stop),
              reconcile: (id, canRead) => approved.reconcile(id, canRead),
            },
          }),
        );

        // The pending request predates this mount and may already be committed. Check
        // its exact receipt before any new review captures this mount's current head.
        const recovery = await approved.reconcile(projectId, isCurrent);
        if (!isCurrent()) return;
        if (recovery.kind === 'needs-approval') {
          showToast(
            'A Joy Code edit still needs confirmation. Review a fresh preview to apply it.',
            'info',
          );
        } else if (recovery.kind === 'request-conflict' || recovery.kind === 'unresolved') {
          showToast(
            'Could not confirm the previous Joy Code approval. Reopen the project to check again.',
            'info',
          );
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [nativeApprovalRequired, projectId, session, showToast, storage, writer]);
  const latestNativeSessionRef = useRef(session);
  latestNativeSessionRef.current = session;
  const hasUnsavedChangesRef = useRef(hasUnsavedChanges);
  hasUnsavedChangesRef.current = hasUnsavedChanges;
  const nativeConfirmedRevisionRef = useRef(nativeConfirmedRevision);
  nativeConfirmedRevisionRef.current = nativeConfirmedRevision;
  const exportStatusRef = useRef(exportStatus);
  exportStatusRef.current = exportStatus;
  const refreshLiveMediaResolverRef = useRef<(() => void) | undefined>(undefined);
  const resyncTimelineMediaRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    const reopen = nativeSave?.reopen;
    const onAcpStreamEvent = (
      window as unknown as {
        readonly joyDesktop?: {
          readonly onAcpStreamEvent?: (
            listener: (ev: Record<string, unknown>) => void,
          ) => () => void;
        };
      }
    ).joyDesktop?.onAcpStreamEvent;
    if (reopen === undefined || typeof onAcpStreamEvent !== 'function') return;
    return subscribeLiveProjectHeadUpdates({
      projectId,
      onAcpStreamEvent,
      getConfirmedRevision: () => nativeConfirmedRevisionRef.current,
      hasUnsavedChanges: () => hasUnsavedChangesRef.current,
      getExportStatus: () => exportStatusRef.current,
      matchesSavedDraft: nativeSave?.matchesSavedDraft,
      readCurrentBundle: () => readCompleteEditorSessionBundle(latestNativeSessionRef.current),
      refreshHeadInPlace: nativeSave?.refreshHeadInPlace,
      registerInPlaceHeadSync: nativeSave?.registerInPlaceHeadSync,
      applyInPlace: ({ revision, bundle }) => {
        const currentSession = latestNativeSessionRef.current;
        currentSession.adoptNativeHeadBundle(bundle);
        nativeConfirmedRevisionRef.current = revision;
        const nextAudio = loadAudioStateFromProject(
          storage,
          projectId,
          currentSession.visualProject,
          {
            allowLegacy: allowLegacyAudio,
          },
        );
        audioStateRef.current = nextAudio;
        setAudioStateRaw(nextAudio);
        invalidateAgentPreviewAfterEdit(currentSession);
        refreshLiveMediaResolverRef.current?.();
        resyncTimelineMediaRef.current?.();
        setRevision((current) => current + 1);
      },
      refreshLiveMediaResolver: () => refreshLiveMediaResolverRef.current?.(),
      reopen,
      showToast,
    });
  }, [
    allowLegacyAudio,
    nativeSave?.matchesSavedDraft,
    nativeSave?.refreshHeadInPlace,
    nativeSave?.registerInPlaceHeadSync,
    nativeSave?.reopen,
    projectId,
    showToast,
    storage,
  ]);
  const browserProjectId = session.timelineProject.id;
  const restoreNativeOriginal = useCallback<NativeRelink>(
    async (entry, file, stillWanted) => {
      if (nativeSave === undefined) return { ok: true };
      const bridge = window.joyDesktop;
      const prefix = 'desktop.media.project.original.restore.';
      if (
        !bridge ||
        !['begin', 'chunk', 'finish', 'abort'].every((name) =>
          bridge.channels.includes(prefix + name),
        )
      )
        return { ok: false, reason: 'write-failed' };
      const catalog = getCatalogProject(storage, projectId);
      if (
        catalog?.timelineProjectId !== session.timelineProject.id ||
        catalog.visualProjectId !== session.visualProject.id
      )
        return { ok: false, reason: 'stale' };
      const request = {
        projectId,
        expectedRevision: nativeSave.confirmedRevision,
        assetId: entry.assetId,
        bytes: file.size,
      };
      return restoreDesktopOriginal(bridge, request, file, stillWanted, () =>
        writer.assertActive(),
      );
    },
    [nativeSave, projectId, session, storage, writer],
  );
  usePublishedValue(missingMediaNativeRelinks, session, restoreNativeOriginal, noPublishedAction);
  const nativeProjectSessionHostFactory = useCallback(async () => {
    const bridge = window.joyDesktop;
    if (
      !bridge?.channels?.includes('desktop.joy-code.project.read') ||
      !bridge.channels.includes('desktop.joy-code.project.commit') ||
      !bridge.channels.includes('desktop.media.project.head.inspect')
    )
      return undefined;
    const [scope, adapters] = await Promise.all([
      import('./project-head-client.js'),
      import('./joy-code-session-native-adapter.js'),
    ]);
    return adapters.createDesktopJoyCodeProjectSessionNativeHost({
      bridge,
      browserProjectId,
      catalogProjectId: projectId,
      resolveNativeHead: async () => {
        writer.assertActive();
        const entry = getCatalogProject(storage, projectId);
        const currentSession = latestNativeSessionRef.current;
        if (
          entry?.timelineProjectId !== browserProjectId ||
          entry.visualProjectId !== currentSession.visualProject.id ||
          currentSession.timelineProject.id !== browserProjectId
        )
          throw new Error(
            'The active Joy Code session does not match the verified project mapping.',
          );
        const head = await scope.inspectDesktopProjectHead(bridge, projectId);
        writer.assertActive();
        if (head.kind !== 'found') throw new Error('Could not verify the saved project revision.');
        return {
          browserProjectId,
          catalogProjectId: projectId,
          projectRevision: head.revision,
          mappingVerified: true,
        };
      },
    });
  }, [browserProjectId, projectId, storage, writer]);
  const nativeProjectSessionChannelsAvailable =
    window.joyDesktop?.channels.includes('desktop.joy-code.project.read') === true &&
    window.joyDesktop.channels.includes('desktop.joy-code.project.commit') &&
    window.joyDesktop.channels.includes('desktop.media.project.head.inspect');
  // One project-lifetime JoyCode session coordinator owned by the active project
  // writer. Dock remounts and hidden panels reuse this single writer/queue.
  // Uses useOwnedLifecycleResource so React StrictMode setup -> cleanup -> setup
  // never reuses a disposed coordinator or executes side effects during render.
  const createProjectSessionCoordinator = useCallback(
    () =>
      createJoyCodeSessionCoordinator({
        browserProjectId,
        catalogProjectId: projectId,
        storage,
        writer,
        initialSessionId: initialJoyCodeAttachmentOwner.sessionId,
        ...(nativeProjectSessionChannelsAvailable ? { nativeProjectSessionHostFactory } : {}),
        autoStart: false,
      }),
    [
      browserProjectId,
      initialJoyCodeAttachmentOwner.sessionId,
      nativeProjectSessionChannelsAvailable,
      nativeProjectSessionHostFactory,
      projectId,
      storage,
      writer,
    ],
  );
  const joyCodeSessionCoordinator = useOwnedLifecycleResource<JoyCodeSessionCoordinator>(
    true,
    createProjectSessionCoordinator,
  )!;
  useEffect(() => {
    const syncSessionId = () => {
      const nextId = joyCodeSessionCoordinator.getSnapshot().activeSessionId;
      setJoyCodeSessionId((current) => (current === nextId ? current : nextId));
    };
    syncSessionId();
    return joyCodeSessionCoordinator.subscribe(syncSessionId);
  }, [joyCodeSessionCoordinator]);
  const latestAgentPolicyRef = useRef(agentPolicy);
  latestAgentPolicyRef.current = agentPolicy;
  const latestActiveAgentRouteRef = useRef(activeAgentRoute);
  latestActiveAgentRouteRef.current = activeAgentRoute;
  const latestJoyAgentRunControllerRef = useRef(joyAgentRunController);
  latestJoyAgentRunControllerRef.current = joyAgentRunController;
  const latestJoyAgentEngineClientRef = useRef(joyAgentEngineClient);
  latestJoyAgentEngineClientRef.current = joyAgentEngineClient;
  const latestNativeApprovalBridgeRef = useRef({
    nativeSave,
    nativeApprovalHost,
  });
  latestNativeApprovalBridgeRef.current = {
    nativeSave,
    nativeApprovalHost,
  };
  const telegramUsageLedger = useMemo(() => new AgentRunUsageLedger(storage), [storage]);
  const latestUndoTimelineRef = useRef<() => void>(() => undefined);
  // One project-lifetime Telegram channel bridge sharing the coordinator and
  // project writer lifetime; stays dormant with zero IPC when disabled/web-only.
  const createProjectTelegramChannelBridge = useCallback(
    () =>
      createJoyCodeTelegramChannelBridge({
        coordinator: joyCodeSessionCoordinator,
        getEditorSession: () => latestNativeSessionRef.current,
        getEngineClient: () => latestJoyAgentEngineClientRef.current,
        getSettings: () => latestAgentPolicyRef.current,
        getActiveConnectionRoute: () => {
          const route = latestActiveAgentRouteRef.current;
          const configuredProfileId =
            latestJoyAgentEngineClientRef.current.getConfiguredProfileId?.();
          if (
            route === undefined ||
            configuredProfileId === undefined ||
            route.connectionId !== configuredProfileId
          ) {
            return undefined;
          }
          return route;
        },
        getAcpSelection: () => acpSelectionStore.getSnapshot(),
        subscribeAcpSelection: acpSelectionStore.subscribe,
        getUsageLedger: () => telegramUsageLedger,
        getRunController: () => latestJoyAgentRunControllerRef.current,
        getConfiguredProfileId: () =>
          latestJoyAgentEngineClientRef.current.getConfiguredProfileId?.(),
        getNativeApproval: () => {
          const current = latestNativeApprovalBridgeRef.current;
          if (current.nativeSave === undefined || current.nativeApprovalHost === undefined) {
            return undefined;
          }
          return {
            host: current.nativeApprovalHost,
            catalogProjectId: projectId,
            observedRevision: current.nativeSave.confirmedRevision,
            beginApprovedWrite: current.nativeSave.beginApprovedWrite,
            acceptProjectedHead: current.nativeSave.acceptProjectedHead,
          };
        },
        isEditorDirty: () => hasUnsavedChangesRef.current,
        isExportActive: () =>
          exportStatusRef.current !== undefined &&
          /preparing|exporting|rendering|encoding|choose where/i.test(exportStatusRef.current),
        onUndoTimeline: async () => {
          const nativeSaveCurrent = latestNativeApprovalBridgeRef.current.nativeSave;
          const revBefore = latestNativeSessionRef.current.projectRevisionId;
          latestUndoTimelineRef.current();
          if (latestNativeSessionRef.current.projectRevisionId === revBefore) {
            return { ok: false, error: 'Undo made no change to the timeline.' };
          }
          if (nativeSaveCurrent?.flushSave !== undefined) {
            const savedRevision = await nativeSaveCurrent.flushSave();
            if (savedRevision === undefined) {
              return { ok: false, error: 'Timeline undo could not be saved to disk.' };
            }
            return { ok: true, savedRevision };
          }
          return { ok: true };
        },
        autoStart: false,
      }),
    [joyCodeSessionCoordinator, projectId, telegramUsageLedger],
  );
  const joyCodeTelegramChannelBridge = useOwnedLifecycleResource<JoyCodeTelegramChannelBridge>(
    true,
    createProjectTelegramChannelBridge,
  )!;
  useEffect(() => {
    if (joyCodeTelegramChannelBridge.getSnapshot().available) {
      void joyCodeTelegramChannelBridge.syncLocalOnlyPolicy(
        agentPolicy.privacyMode === 'local-only',
      );
    }
  }, [agentPolicy.privacyMode, joyCodeTelegramChannelBridge]);
  // Dockview keeps the panel component type stable across workspace renders.
  // Its cached PanelContent therefore cannot close over changing host props;
  // keep the live Native approval capability behind a stable ref instead.
  const nativeApprovalPanelPropsRef = useRef({
    nativeSave,
    nativeApprovalRequired,
    nativeApprovalHost,
    nativeProjectSessionHostFactory: nativeProjectSessionChannelsAvailable
      ? nativeProjectSessionHostFactory
      : undefined,
    sessionCoordinator: joyCodeSessionCoordinator,
    telegramChannelBridge: joyCodeTelegramChannelBridge,
  });
  nativeApprovalPanelPropsRef.current = {
    nativeSave,
    nativeApprovalRequired,
    nativeApprovalHost,
    nativeProjectSessionHostFactory: nativeProjectSessionChannelsAvailable
      ? nativeProjectSessionHostFactory
      : undefined,
    sessionCoordinator: joyCodeSessionCoordinator,
    telegramChannelBridge: joyCodeTelegramChannelBridge,
  };
  // Missing project media for the timeline, the Inspector and the monitor (T-R03). The list comes
  // from the same host as the Assets panel, so every surface agrees with the Review dialog.
  const [missingMediaEntries, setMissingMediaEntries] = useState<readonly MissingMediaEntry[]>([]);
  const [missingMediaTick, setMissingMediaTick] = useState(0);
  useEffect(() => {
    let current = true;
    void missingMediaHostFor(session)
      .list()
      .then(
        (next) => {
          if (current)
            setMissingMediaEntries((previous) => retainEmptyMissingMedia(previous, next));
        },
        () => undefined,
      );
    return () => {
      current = false;
    };
  }, [session, session.projectRevisionId, missingMediaTick]);
  // A recovery still in flight when its session is closed or replaced aborts before it dispatches.
  useEffect(() => () => missingMediaHostFor(session).retire(), [session]);
  // The list waits for the sample copy only briefly, so it lists again once the copy settles.
  useEffect(() => {
    let current = true;
    void sampleMediaCopies.get(session)?.finally(() => {
      if (current) setMissingMediaTick((tick) => tick + 1);
    });
    return () => {
      current = false;
    };
  }, [session]);
  const missingAssetIds = useMemo(
    () => missingAssetIdSet(missingMediaEntries),
    [missingMediaEntries],
  );
  const confirmedMissingAssetIds = useMemo(
    () =>
      missingAssetIdSet(
        missingMediaEntries.filter(
          (entry) => entry.state !== 'copying' && entry.reason !== 'catalog-unchecked',
        ),
      ),
    [missingMediaEntries],
  );
  useLayoutEffect(() => {
    session.setTrimMissingAssets(confirmedMissingAssetIds);
  }, [session, confirmedMissingAssetIds]);
  const { exportPreset, exportCanvas, exportPresetMismatch, setExportPresetMismatch } =
    useExportPresetSelection(session, showToast);
  useEffect(() => {
    let current = true;
    setCodecVerifierAvailable((previous) =>
      retainCodecVerifierAvailability(previous, { hevc: false, vp9: false }),
    );
    const size = resolveExportSettings(exportPreset, {
      width: exportCanvas.width,
      height: exportCanvas.height,
    });
    void Promise.all([
      canVerifyDeliveryCodec('hevc', size.width, size.height),
      canVerifyDeliveryCodec('vp9', size.width, size.height),
    ]).then(([hevc, vp9]) => {
      if (current)
        setCodecVerifierAvailable((previous) =>
          retainCodecVerifierAvailability(previous, { hevc, vp9 }),
        );
    });
    return () => {
      current = false;
    };
  }, [exportPreset, exportCanvas.width, exportCanvas.height]);
  const formatReadout = canvasFormatReadout(exportCanvas, exportPreset);
  const codecWarning =
    exportVideoFormat !== 'h264' && !codecVerifierAvailable[exportVideoFormat]
      ? `${exportVideoFormat.toUpperCase()} verification is unavailable or still being checked for this size.`
      : undefined;
  const exportPresetWarning =
    exportPresetMismatch === undefined
      ? undefined
      : exportPresetMismatchMessage(exportPresetMismatch);
  useEffect(() => {
    if (window.__JOY_RELEASE_OBSERVER__ !== true) return;
    window.__JOY_RELEASE_TIMELINE_PROBE__ = () =>
      runReleaseObserverTimelineProbe(session.timelineProject, session.visualProject);
    return () => {
      delete window.__JOY_RELEASE_TIMELINE_PROBE__;
    };
  }, [session]);
  const [transientAudioPreview, setTransientAudioPreview] = useState<AudioState | undefined>(
    undefined,
  );
  const [transientVisualPreview, setTransientVisualPreview] = useState<JoyProjectV1 | undefined>(
    undefined,
  );
  useEffect(() => {
    setTransientAudioPreview(undefined);
    setTransientVisualPreview(undefined);
  }, [projectId]);
  // Audio commands keep static mixer state in the project. Universal
  // automation is sampled only for the current playback instant, so it never
  // mutates that durable mixer state while the playhead advances.
  const previewAudioState: AudioState = (() => {
    if (transientAudioPreview !== undefined) return transientAudioPreview;
    const projectAudio = session.visualProject.audio;
    if (projectAudio === undefined) return audioState;
    const evaluated = evaluateProjectAudioAtTime(
      projectAudio,
      session.visualProject.propertyAnimations,
      {
        compositionTimeUs: state.playheadUs,
        audioTimelineTimeUs: state.playheadUs,
      },
    );
    return { clips: evaluated.clips, buses: evaluated.buses, effects: audioState.effects };
  })();
  const previewAudioStateRef = useRef(previewAudioState);
  previewAudioStateRef.current = previewAudioState;
  // Dockview keeps panel instances independently from this workspace render.
  // Keep compound drill-in state here, rather than inside the panel component,
  // so opening a child timeline survives the project update that created it.
  const [activeTimelineLocation, setActiveTimelineLocation] = useState(() => ({
    compositionId: session.timelineProject.rootCompositionId,
    instancePath: [] as readonly string[],
  }));
  const [openCompoundTabs, setOpenCompoundTabs] = useState<
    readonly {
      readonly panelId: string;
      readonly badge: number;
      readonly compositionId: string;
      readonly instancePath: readonly string[];
    }[]
  >([]);
  const openCompoundTabsRef = useRef(openCompoundTabs);
  openCompoundTabsRef.current = openCompoundTabs;
  const activeTimelineCompositionId = activeTimelineLocation.compositionId;
  const activeTimelineInstancePath = activeTimelineLocation.instancePath;
  const activeTimelineInstancePathRef = useRef(activeTimelineInstancePath);
  const activeImportDestinationRef = useRef<ImportDestination>(activeTimelineLocation);
  const setActiveTimelineCompositionId = useCallback(
    (compositionId: string, instancePath: readonly string[]) => {
      const destination = { compositionId, instancePath };
      if (!sameImportDestination(activeImportDestinationRef.current, destination)) {
        invalidateMediaImports();
        activeImportDestinationRef.current = destination;
      }
      activeTimelineInstancePathRef.current = instancePath;
      setActiveTimelineLocation(destination);
    },
    [invalidateMediaImports],
  );
  useEffect(() => {
    if (
      timelineCompositionView(
        session.timelineProject,
        activeTimelineCompositionId,
        activeTimelineInstancePath,
      ) !== undefined
    )
      return;
    // An instance removed by edit/undo must not silently select another occurrence.
    setActiveTimelineCompositionId(session.timelineProject.rootCompositionId, []);
  }, [
    activeTimelineCompositionId,
    activeTimelineInstancePath,
    session.timelineProject,
    setActiveTimelineCompositionId,
  ]);
  const applyPreviewAudioMix = useCallback(
    (
      activeVideoClip: RootTimelineVideoClip | undefined,
      mix: Pick<AudioState, 'clips' | 'buses'>,
    ) => {
      const videoGain = previewGainNodeRef.current;
      const videoPan = previewPanNodeRef.current;
      const replacementGain = replacementGainNodeRef.current;
      const replacementPan = replacementPanNodeRef.current;
      if (!videoGain || !videoPan || !replacementGain || !replacementPan) return;
      const clipConfig = activeVideoClip === undefined ? undefined : mix.clips[activeVideoClip.id];
      const activeTrackMuted = activeVideoClip?.isTrackMuted === true;
      const master = mix.buses.find((bus) => bus.id === 'master') ?? mix.buses[0];
      const hasSolo = hasEligibleAudioClipSolo(
        flattenRootTimelineVideoClips(session.timelineProject, undefined, session.visualProject),
        session.visualProject.assets,
        mix.clips,
        canPlayAuthoredRemap,
      );
      const clipAudible =
        !activeTrackMuted &&
        clipConfig?.mute !== true &&
        clipAudioAudibleBySolo(hasSolo, clipConfig);
      const gain =
        (master?.mute ? 0 : (master?.gain ?? 1)) * (clipAudible ? (clipConfig?.gain ?? 1) : 0);
      const pan = Math.max(-1, Math.min(1, (master?.pan ?? 0) + (clipConfig?.pan ?? 0)));
      const replacementActive =
        proxyAudioActiveRef.current ||
        (activeVideoClip !== undefined &&
          clipConfig?.sourceAssetId !== undefined &&
          clipConfig.sourceAssetId !== activeVideoClip.assetId);
      videoGain.gain.value = replacementActive ? 0 : gain;
      replacementGain.gain.value = replacementActive ? gain : 0;
      videoPan.pan.value = pan;
      replacementPan.pan.value = pan;
    },
    [session, canPlayAuthoredRemap],
  );
  // Sync's async continuation reads the latest mixer and samples automation at
  // its exact requested time before native playback starts.
  const applyPreparedAudioMixRef = useRef<(clip: RootTimelineVideoClip, timeUs: number) => void>(
    () => undefined,
  );
  applyPreparedAudioMixRef.current = (clip, timeUs) => {
    const projectAudio = session.visualProject.audio;
    const mix =
      projectAudio === undefined
        ? audioState
        : evaluateProjectAudioAtTime(projectAudio, session.visualProject.propertyAnimations, {
            compositionTimeUs: timeUs,
            audioTimelineTimeUs: timeUs,
          });
    applyPreviewAudioMix(clip, mix);
  };
  useEffect(() => {
    // Selection can change independently of the prepared primary/replacement
    // media, even while its play promise is pending.
    try {
      const owner = state.playing ? playbackOperationRef.current.mediaOwner : undefined;
      const ownerClip = owner !== undefined && 'clip' in owner ? owner.clip : undefined;
      const activeClip =
        ownerClip ??
        activeVideoClipAt(
          session.timelineProject,
          state.playheadUs,
          state.selectedIds,
          session.visualProject,
          activeTimelineInstancePath,
        );
      applyPreviewAudioMix(activeClip, previewAudioState);
    } catch (error) {
      if (!(error instanceof UnsupportedClippedTimeRemapError)) throw error;
      if (state.playing) {
        playbackOperationRef.current.begin(false);
        videoRef.current?.pause();
        replacementAudioRef.current?.pause();
        freezeWallStartRef.current = undefined;
        reverseWallStartRef.current = undefined;
        reverseFrameInFlightRef.current = undefined;
        stateRef.current = { ...stateRef.current, playing: false };
        setState((current) => ({ ...current, playing: false }));
        showToast(UNSUPPORTED_PLAYBACK_MESSAGE, 'error');
      }
    }
  }, [
    applyPreviewAudioMix,
    previewAudioGraphReady,
    previewAudioState,
    session,
    state.playheadUs,
    state.selectedIds,
    state.playing,
    activeTimelineInstancePath,
    showToast,
  ]);
  const audioMigrationRef = useRef<EditorSession | undefined>(undefined);
  useEffect(() => {
    if (audioMigrationRef.current === session) return;
    audioMigrationRef.current = session;
    let nextVisual = pruneOrphanedTextPresentations(session.timelineProject, session.visualProject);
    const canonical = readProjectAudio();
    if (allowLegacyAudio && nextVisual.audio === undefined) {
      nextVisual = withProjectAudio(nextVisual, canonical);
    }
    if (nextVisual !== session.visualProject) {
      session.synchronizeVisualProject(nextVisual);
      setRevision((revision) => revision + 1);
    }
    audioStateRef.current = canonical;
    setAudioStateRaw((previous) => (previous === canonical ? previous : canonical));
    setAudioHydrated(true);
  }, [allowLegacyAudio, readProjectAudio, session]);
  const controlPlaneOwnerKey = 'local';
  const controlPlaneProject = useMemo(
    () =>
      getOrCreateControlPlaneProjectBinding(storage, session.visualProject, {
        ownerKey: controlPlaneOwnerKey,
      }),
    [controlPlaneOwnerKey, session.visualProject, storage],
  );
  const transcriptionOwnerRef = useRef({
    projectId,
    controlPlaneProjectId: controlPlaneProject.controlPlaneProjectId,
  });
  transcriptionOwnerRef.current = {
    projectId,
    controlPlaneProjectId: controlPlaneProject.controlPlaneProjectId,
  };
  const trimOwnerRef = useRef({ projectId, session, revision: nativeSave?.confirmedRevision });
  trimOwnerRef.current = { projectId, session, revision: nativeSave?.confirmedRevision };
  const exportSaveRef = useRef(nativeSave);
  exportSaveRef.current = nativeSave;
  const [controlPlaneProjectReady, setControlPlaneProjectReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | undefined;
    const controlPlaneProjectId = controlPlaneProject.controlPlaneProjectId;
    setControlPlaneProjectReady(false);
    void mediaControlPlaneClient
      .ensureProject(controlPlaneProject.controlPlaneProjectId, controlPlaneProject.title)
      .then(() => {
        if (cancelled) return;
        controlPlaneProjectEnsureFailuresRef.current.delete(controlPlaneProjectId);
        setControlPlaneProjectReady(true);
      })
      .catch(() => {
        if (cancelled) return;
        const failures =
          (controlPlaneProjectEnsureFailuresRef.current.get(controlPlaneProjectId) ?? 0) + 1;
        controlPlaneProjectEnsureFailuresRef.current.set(controlPlaneProjectId, failures);
        if (failures >= CONTROL_PLANE_PROJECT_ENSURE_MAX_ATTEMPTS) {
          showToast('Project setup is temporarily unavailable. Reload to retry.', 'error');
          return;
        }
        const retryDelayMs = Math.min(
          CONTROL_PLANE_PROJECT_ENSURE_RETRY_INITIAL_MS * 2 ** Math.max(0, failures - 1),
          CONTROL_PLANE_PROJECT_ENSURE_RETRY_MAX_MS,
        );
        retryTimer = window.setTimeout(() => {
          if (!cancelled) setControlPlaneProjectEnsureRetry((retry) => retry + 1);
        }, retryDelayMs);
      });
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [
    controlPlaneProject.controlPlaneProjectId,
    controlPlaneProject.title,
    controlPlaneProjectEnsureRetry,
    showToast,
  ]);
  useEffect(() => {
    if (requestNativeSave !== undefined || !controlPlaneProjectReady) return;
    const controlPlaneProjectId = controlPlaneProject.controlPlaneProjectId;
    const hydrationProjects = remoteDocumentHydrationRef.current;
    if (hydrationProjects.has(controlPlaneProjectId)) return;
    hydrationProjects.add(controlPlaneProjectId);
    const autosync = remoteDocumentAutosyncRef.current;
    if (autosync === null) return;
    let cancelled = false;
    let settled = false;
    const bootstrapAbort = new AbortController();
    let retryTimer: number | undefined;
    void autosync
      .bootstrap(
        session,
        controlPlaneProject,
        () => mediaControlPlaneClient.projectDocument(controlPlaneProjectId),
        controlPlaneOwnerKey,
        bootstrapAbort.signal,
      )
      .then((result) => {
        if (cancelled) return;
        settled = true;
        if (result.kind === 'cancelled') {
          hydrationProjects.delete(controlPlaneProjectId);
          return;
        }
        remoteDocumentHydrationFailuresRef.current.delete(controlPlaneProjectId);
        if (result.kind === 'local-changed') {
          showToast(
            'A newer local edit was kept; the cloud document was not applied. Save again to reconcile it.',
            'error',
          );
          // The remote read completed and ProjectDocumentAutosync retained its
          // revision as the next write's CAS base. Permit that recovery write.
          setRemoteDocumentBootstrapProjectId(controlPlaneProjectId);
          return;
        }
        // Both an existing remote head and an explicit missing-document read
        // are a write barrier: only after either result may ordinary editor
        // mutations be auto-saved.
        setRemoteDocumentBootstrapProjectId(controlPlaneProjectId);
        if (result.kind === 'hydrated') setRevision((revision) => revision + 1);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        settled = true;
        // A failed bootstrap must not leave this project permanently marked as
        // hydrated. Retry the read with the same bounded cadence as autosync;
        // writes stay behind the bootstrap barrier until it succeeds.
        hydrationProjects.delete(controlPlaneProjectId);
        const failures =
          (remoteDocumentHydrationFailuresRef.current.get(controlPlaneProjectId) ?? 0) + 1;
        remoteDocumentHydrationFailuresRef.current.set(controlPlaneProjectId, failures);
        const retryDelayMs = Math.min(2_000 * 2 ** Math.max(0, failures - 1), 60_000);
        retryTimer = window.setTimeout(() => {
          if (!cancelled) setRemoteDocumentBootstrapRetry((retry) => retry + 1);
        }, retryDelayMs);
        showToast(
          `The project could not be loaded: ${error instanceof Error ? error.message : String(error)}. Retrying shortly.`,
          'error',
        );
      });
    return () => {
      cancelled = true;
      bootstrapAbort.abort();
      if (!settled) hydrationProjects.delete(controlPlaneProjectId);
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [
    controlPlaneOwnerKey,
    controlPlaneProject,
    controlPlaneProjectReady,
    remoteDocumentBootstrapRetry,
    requestNativeSave,
    session,
    showToast,
  ]);
  useEffect(() => {
    if (requestNativeSave !== undefined || !controlPlaneProjectReady) return;
    if (remoteDocumentBootstrapProjectId !== controlPlaneProject.controlPlaneProjectId) return;
    remoteDocumentAutosyncRef.current?.schedule(
      controlPlaneProject,
      session.visualProject,
      session.projectRevisionId,
      controlPlaneOwnerKey,
      // R2 / GAP 1a: the current Look Instances document rides the same PUT
      // under the same revision id. The project revision already advances on a
      // Look-only write (`:looks=N`), so this effect fires for a pure detach.
      session.lookInstances,
    );
  }, [
    controlPlaneOwnerKey,
    controlPlaneProject,
    controlPlaneProjectReady,
    remoteDocumentBootstrapProjectId,
    requestNativeSave,
    session.projectRevisionId,
    session.visualProject,
    session.lookInstances,
  ]);
  const creativeBriefRunner = useCallback(
    (requestText: string, options?: CreativeBriefRunOptions) => {
      const routeBaseUrl = activeAgentRoute?.baseUrl;
      let isStrictlyLoopbackRoute = false;
      if (routeBaseUrl !== undefined) {
        try {
          isStrictlyLoopbackRoute = isLoopbackOrLocalHost(new URL(routeBaseUrl).host);
        } catch {
          isStrictlyLoopbackRoute = false;
        }
      }
      if (agentPolicy.privacyMode === 'local-only' && !isStrictlyLoopbackRoute)
        return Promise.reject(
          new Error('Remote JOY Agent processing is disabled by the Local only privacy policy.'),
        );
      const composition =
        session.timelineProject.compositions[session.timelineProject.rootCompositionId];
      const snapshot = createJoyAgentContextSnapshot({
        projectId: session.visualProject.id,
        revision: session.projectRevisionId,
        selectedClipIds: stateRef.current.selectedIds,
        playheadUs: stateRef.current.playheadUs,
        ...(composition === undefined
          ? {}
          : {
              clips: composition.tracks.flatMap((track) =>
                track.clips.map((clip) => ({
                  id: clip.id,
                  trackId: track.id,
                  startUs: clip.startUs,
                  durationUs: clip.durationUs,
                })),
              ),
            }),
        assets: Object.values(session.visualProject.assets).map((asset) => ({
          id: asset.id,
          kind: asset.kind,
          displayName: asset.displayName,
        })),
      });
      return runCreativeBriefTask({
        client: joyAgentEngineClient,
        projectId: session.visualProject.id,
        revisionId: session.projectRevisionId,
        request: requestText,
        context: snapshot,
        allowRemote: true,
        ...(options?.onRunStart === undefined ? {} : { onRunStart: options.onRunStart }),
        ...(options?.onEvent === undefined ? {} : { onEvent: options.onEvent }),
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        ...(options?.isCancelled === undefined ? {} : { isCancelled: options.isCancelled }),
      });
    },
    [
      agentPolicy.privacyMode,
      activeAgentRoute?.baseUrl,
      joyAgentEngineClient,
      session.projectRevisionId,
      session.timelineProject,
      session.visualProject,
    ],
  );
  const onCreativeBriefOptIn = useCallback(async () => {
    if (creativeBriefOptedIn) return;
    setAgentSettingsOpen(true);
  }, [creativeBriefOptedIn]);
  const visualProjectId = session.visualProject.id;
  const visualProjectAssets = session.visualProject.assets;
  const visualProjectAssetsKey = mediaResolverAssetsSignature(visualProjectId, visualProjectAssets);
  // ProjectMediaResolver only consults project.id and project.assets; retaining the previous
  // reference while the structural asset signature is unchanged avoids `<video>` teardown on
  // text/transform/post-export snapshot replacements without suppressing hook lint rules.
  const [mediaResolverState, setMediaResolverState] = useState<{
    readonly key: string;
    readonly project: JoyProjectV1;
  }>(() => ({ key: visualProjectAssetsKey, project: session.visualProject }));
  const mediaResolverProject =
    mediaResolverState.key === visualProjectAssetsKey
      ? mediaResolverState.project
      : session.visualProject;
  if (mediaResolverState.key !== visualProjectAssetsKey) {
    setMediaResolverState({ key: visualProjectAssetsKey, project: session.visualProject });
  }
  const mediaResolver = useMemo(
    () =>
      new ProjectMediaResolver({
        projectId: controlPlaneProject.controlPlaneProjectId,
        editorProjectId: projectId,
        controlPlaneReady: controlPlaneProjectReady,
        project: mediaResolverProject,
        client: mediaControlPlaneClient,
        originalCache: {
          get: (assetId) => originalAssetCachePromise.then((cache) => cache.get(assetId)),
        },
      }),
    [
      controlPlaneProject.controlPlaneProjectId,
      controlPlaneProjectReady,
      mediaResolverProject,
      projectId,
    ],
  );
  const invalidateMediaResolver = useCallback(
    () =>
      mediaResolver.clear(() => {
        previewOverlayPoolRef.current?.resetSources();
        mediaResolver.detachConsumerIfOwned(videoRef.current ?? lastVideoRef.current);
        mediaResolver.detachConsumerIfOwned(
          replacementAudioRef.current ?? lastReplacementAudioRef.current,
        );
        mediaResolver.detachConsumerIfOwned(partnerVideoRef.current);
        if (
          partnerVideoRef.current !== null &&
          !mediaResolver.ownsConsumer(partnerVideoRef.current)
        ) {
          activeMediaConsumersRef.current.delete(partnerVideoRef.current);
        }
        for (const consumer of Array.from(activeMediaConsumersRef.current)) {
          if (mediaResolver.detachConsumerIfOwned(consumer)) {
            activeMediaConsumersRef.current.delete(consumer);
          }
        }
      }),
    [mediaResolver],
  );
  useLayoutEffect(() => () => invalidateMediaResolver(), [invalidateMediaResolver]);
  usePublishedValue(missingMediaInvalidators, session, invalidateMediaResolver, noPublishedAction);
  // Dockview holds panel component identities stable, so use the current
  // resolver through a host-only ref rather than capturing the resolver from
  // the panel's first render. Its only exposed operation returns a local Blob
  // to the decoder; no URL, path, or Blob crosses the model RPC seam.
  const mediaResolverRef = useRef(mediaResolver);
  mediaResolverRef.current = mediaResolver;
  // Published from a layout effect (never during render), and the missing-media list reloads with it.
  const refreshMissingMedia = useCallback(() => setMissingMediaTick((tick) => tick + 1), []);
  usePublishedValue(missingMediaResolvers, session, mediaResolver, refreshMissingMedia);
  refreshLiveMediaResolverRef.current = () => {
    invalidateMediaResolver();
    refreshMissingMedia();
  };
  const observationWorkerRef = useRef<ObservationWorkerClient | undefined>(undefined);
  const getObservationWorker = useCallback((): ObservationWorkerClient => {
    const existing = observationWorkerRef.current;
    if (existing !== undefined) return existing;
    const worker = new ObservationWorkerClient();
    observationWorkerRef.current = worker;
    return worker;
  }, []);
  useEffect(() => {
    return () => {
      const worker = observationWorkerRef.current;
      observationWorkerRef.current = undefined;
      if (worker !== undefined) void worker.close();
    };
  }, []);
  /**
   * Build a fresh evidence/cache scope per model run. The factory advertises
   * observation only when the current canonical project contains a complete,
   * integrity-bound video descriptor. A missing or changed asset therefore
   * leaves the Worker on its safe legacy tool catalog.
   */
  const observationAdapterFactory = useMemo<JoyAgentObservationAdapterFactory>(
    () => ({
      create({ projectId: observationProjectId, revision, currentAuthority }) {
        const observationSession = sessionRef.current;
        if (
          observationSession === null ||
          observationSession.visualProject.id !== observationProjectId ||
          observationSession.projectRevisionId !== revision
        )
          return undefined;

        const observationAssets = observationSession.visualProject.assets;
        if (
          !Object.values(observationAssets).some(
            (asset) => observationMetadataForAsset(asset) !== undefined,
          )
        )
          return undefined;

        const evidenceStore = createEvidenceStore();
        return createJoyAgentObservationHostBridge({
          projectId: observationProjectId,
          resolver: {
            resolveObservationSource: (assetId) =>
              mediaResolverRef.current.resolveObservationSource(assetId),
          },
          // Defer construction until an observation tool actually requests
          // local bytes; a text-only edit never starts the decoder Worker.
          worker: {
            frames(request, signal) {
              return getObservationWorker().frames(request, signal);
            },
          },
          evidenceStore,
          cache: createObservationCache({
            maxBytes: JOY_AGENT_OBSERVATION_CACHE_MAX_BYTES,
            assertProjectClearable: evidenceStore.assertProjectClearable,
          }),
          assetLookup: (assetId) => observationMetadataForAsset(observationAssets[assetId]),
          currentAuthority,
        });
      },
    }),
    [getObservationWorker],
  );
  /**
   * Sticker images are drawn from the local cache, but a reopened cloud
   * document may not have that browser's OPFS bytes. Reuse the authenticated,
   * integrity-checking resolver so cloud-backed 3D renders (and ordinary
   * images) recover instead of appearing as blank layers after a reload.
   */
  const loadProjectAssetBlob = useCallback(
    async (assetId: string, signal?: AbortSignal): Promise<Blob | undefined> => {
      const staged = appAgentPreviewStore.getBundle();
      if (
        staged?.baseRevision === session.projectRevisionId &&
        staged.document?.preview.assets[assetId]
      ) {
        const bytes = appAgentPreviewStore.stockFrames?.(staged.version)?.get(assetId);
        if (bytes) return bytes;
      }
      // A session edit can advance the timeline cache before React publishes its new resolver.
      // Resolve against the current document in that interval, then release the temporary source.
      const project = session.visualProject;
      const assetKey = session.timelineMediaCacheScope.assetKey(assetId);
      const resolver =
        project.id === mediaResolverProject.id && project.assets === mediaResolverProject.assets
          ? mediaResolver
          : mediaResolver.forkForProject(project);
      try {
        signal?.throwIfAborted();
        const source = await resolver.resolve(assetId);
        signal?.throwIfAborted();
        const response = await fetch(source.url, signal === undefined ? undefined : { signal });
        if (!response.ok) return undefined;
        const blob = await response.blob();
        return session.timelineMediaCacheScope.assetKey(assetId) === assetKey ? blob : undefined;
      } catch {
        return undefined;
      } finally {
        if (resolver !== mediaResolver) resolver.clear();
      }
    },
    [mediaResolver, mediaResolverProject, session],
  );
  const decodeAudioLane = useCallback<AudioLaneMonitorInput['decode']>(
    async (clip, assetId, sampleRate, signal) => {
      const maximumStereoBytes =
        (clip.durationUs / 1_000_000) * sampleRate * 2 * Float32Array.BYTES_PER_ELEMENT;
      if (maximumStereoBytes > AUDIO_LANE_MAX_VOICE_BYTES) return undefined;
      const blob = await loadProjectAssetBlob(assetId, signal);
      if (blob === undefined) return undefined;
      const [{ decodeExportAudioWindow }, { prepareExportAudioChannels }] = await Promise.all([
        import('./export-audio-window.js'),
        import('./export-audio.js'),
      ]);
      const timing = {
        sourceInUs: clip.sourceInUs,
        durationUs: clip.durationUs,
        ...(clip.playbackRate === undefined ? {} : { playbackRate: clip.playbackRate }),
        ...(clip.reversed === undefined ? {} : { reversed: clip.reversed }),
      };
      const window = await decodeExportAudioWindow({
        blob,
        clip: timing,
        outputSampleRate: sampleRate,
        label: assetId,
        signal,
      });
      if (window === undefined || signal.aborted) return undefined;
      return {
        channels: prepareExportAudioChannels(
          window.channels,
          window.sampleRate,
          sampleRate,
          timing,
          window.firstSample,
        ),
        sampleRate,
      };
    },
    [loadProjectAssetBlob],
  );
  useEffect(() => {
    const context = audioContextRef.current;
    const output = previewMixBusRef.current;
    const monitor = audioLaneMonitorRef.current;
    if (context === null || output === null || monitor === null) return;
    monitor.sync({
      canPlayAuthoredRemap,
      projectId,
      timeline: session.timelineProject,
      visual: session.visualProject,
      audio: previewAudioState,
      playheadUs: state.playheadUs,
      playing: state.playing,
      seekRevision: audioMonitorSeekRevisionRef.current,
      context,
      output,
      decode: decodeAudioLane,
    });
  }, [
    previewAudioGraphReady,
    canPlayAuthoredRemap,
    decodeAudioLane,
    mediaReadyRevision,
    previewAudioState,
    projectId,
    session.timelineProject,
    session.visualProject,
    state.playheadUs,
    state.playing,
  ]);
  const resolveAudioAssetUrl = useCallback(async (assetId: string): Promise<string> => {
    const source = await mediaResolverRef.current.resolve(assetId);
    return source.url;
  }, []);
  const exportEditableProject = useCallback(async () => {
    const entry = getCatalogProject(storage, projectId);
    if (entry === undefined) {
      showToast('The current project is no longer in the library.', 'error');
      return;
    }
    try {
      const options = { assetBlobLoader: loadProjectAssetBlob };
      const adoptedBundle =
        initialSession === undefined ? undefined : readCompleteEditorSessionBundle(session);
      if (initialSession !== undefined && adoptedBundle === undefined) {
        throw new Error('The adopted draft is incomplete. Recover it before exporting.');
      }
      const pkg =
        adoptedBundle === undefined
          ? await createProjectPackage(entry, storage, options)
          : await createProjectPackageFromBundle(entry, adoptedBundle, options);
      const filename = `${entry.title.replace(/[^a-z0-9._-]+/gi, '-').replace(/^-|-$/g, '') || 'joy-project'}.joyproject.json`;
      triggerBrowserDownload(
        new Blob([JSON.stringify(pkg, null, 2)], {
          type: 'application/vnd.joy-media.project+json',
        }),
        filename,
      );
      const missing = pkg.media.filter((asset) => asset.status === 'missing').length;
      showToast(
        missing === 0
          ? `Editable project package downloaded with all media.`
          : `Editable project package downloaded; ${missing} media ${missing === 1 ? 'file is' : 'files are'} marked missing.`,
        missing === 0 ? 'success' : 'info',
      );
    } catch (error) {
      showToast(
        error instanceof Error
          ? `Project package export failed: ${error.message}`
          : 'Project package export failed.',
        'error',
      );
    }
  }, [initialSession, loadProjectAssetBlob, projectId, session, showToast, storage]);
  const agentCommandBusRef = useRef<ReturnType<typeof createAgentCommandBus> | null>(null);
  if (agentCommandBusRef.current === null)
    agentCommandBusRef.current = createAgentCommandBus(session, () =>
      setRevision((revision) => revision + 1),
    );
  const historyEntries = session.historyEntries;
  const stateRef = useRef(state);
  stateRef.current = state;
  const lastPausedPlayheadUsRef = useRef(state.playheadUs);
  if (!state.playing) {
    lastPausedPlayheadUsRef.current = state.playheadUs;
  }
  const pausedPlayheadUs = lastPausedPlayheadUsRef.current;
  // WP-15.1/15.2: memoized on durable project/audio/selection/paused-playhead
  // state so 60Hz playback ticks and timeline zoom updates do not rebuild
  // EditorContext while paused seeks and pauses update immediately.
  const agentContext = useMemo(() => {
    const selectedClipIdSet = new Set(state.selectedIds);
    const selectedTrackIds =
      session.timelineProject.compositions[session.timelineProject.rootCompositionId]?.tracks
        .filter((track) => track.clips.some((clip) => selectedClipIdSet.has(clip.id)))
        .map((track) => track.id) ?? [];
    return buildEditorContext(session.timelineProject, undefined, agentCommandBusRef.current!, {
      liveAudio: audioState,
      creativeProject: session.visualProject,
      selection: {
        selectedClipIds: state.selectedIds,
        selectedTrackIds,
        playheadUs: pausedPlayheadUs,
      },
      recentHistory: historyEntries.map((entry) => entry.label),
    });
  }, [
    audioState,
    historyEntries,
    pausedPlayheadUs,
    session.timelineProject,
    session.visualProject,
    state.selectedIds,
  ]);
  const audioMonitorSeekRevisionRef = useRef(0);
  const lastMediaTimeUsRef = useRef<number | undefined>(undefined);
  const lastDiagnosticsObservedUsRef = useRef<number | undefined>(undefined);
  const freezeWallStartRef = useRef<{ wallMs: number; playheadUs: number } | undefined>(undefined);
  /** Reverse playback is browser-seek driven because HTMLMediaElement has no portable negative rate. */
  const reverseWallStartRef = useRef<
    { readonly wallMs: number; readonly playheadUs: number; readonly epoch: number } | undefined
  >(undefined);
  const reverseFrameInFlightRef = useRef<number | undefined>(undefined);
  /** The playing effect publishes its current capture tick for async media loads. */
  const playbackTickRef = useRef<(() => void) | undefined>(undefined);

  const pausedPreviewFrameWaitRef = useRef<AbortController | null>(null);
  const pausedScrubFlightRef = useRef<{ startedAtMs: number } | null>(null);
  const latestPausedScrubTargetUsRef = useRef<number | undefined>(undefined);
  const previewWorkspaceMountedRef = useRef(true);
  const audioOnlyPrepareRef = useRef<AbortController | null>(null);
  useEffect(() => {
    previewWorkspaceMountedRef.current = true;
    return () => {
      previewWorkspaceMountedRef.current = false;
      pausedScrubFlightRef.current = null;
      latestPausedScrubTargetUsRef.current = undefined;
    };
  }, []);
  const abortPausedPreviewWaitOnly = useCallback(() => {
    pausedPreviewFrameWaitRef.current?.abort();
    pausedPreviewFrameWaitRef.current = null;
  }, []);
  const abortPausedPreviewFrameWait = useCallback(() => {
    pausedPreviewFrameWaitRef.current?.abort();
    pausedPreviewFrameWaitRef.current = null;
    pausedScrubFlightRef.current = null;
    latestPausedScrubTargetUsRef.current = undefined;
  }, []);

  const rememberClipFrame = useCallback((clipId: string, bitmap: ImageDataLike) => {
    const cache = clipFrameCacheRef.current;
    const prev = cache.get(clipId);
    if (prev !== undefined) {
      clipFrameCacheBytesRef.current = Math.max(
        0,
        clipFrameCacheBytesRef.current - estimateImageDataBytes(prev),
      );
      cache.delete(clipId);
    }
    cache.set(clipId, bitmap);
    clipFrameCacheBytesRef.current += estimateImageDataBytes(bitmap);
    while (clipFrameCacheBytesRef.current > CLIP_FRAME_CACHE_MAX_BYTES && cache.size > 1) {
      const oldestKey = cache.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldest !== undefined) {
        clipFrameCacheBytesRef.current = Math.max(
          0,
          clipFrameCacheBytesRef.current - estimateImageDataBytes(oldest),
        );
      }
    }
    setClipFrameTick((tick) => tick + 1);
  }, []);

  const ensurePartnerDecoder = useCallback((): {
    video: HTMLVideoElement;
    decoder: HtmlMediaDecoder;
  } => {
    if (partnerVideoRef.current === null) {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      partnerVideoRef.current = video;
    }
    if (partnerCanvasRef.current === null) {
      const canvas = document.createElement('canvas');
      canvas.width = 0;
      canvas.height = 0;
      partnerCanvasRef.current = canvas;
    }
    if (partnerDecoderRef.current === null) {
      partnerDecoderRef.current = createHtmlMediaDecoder(
        partnerVideoRef.current,
        partnerCanvasRef.current,
      );
      recordPreviewResourceCreated(
        'partner-decoder',
        `${previewResourcePrefixRef.current}:partner`,
      );
    }
    return { video: partnerVideoRef.current, decoder: partnerDecoderRef.current };
  }, []);
  useEffect(
    () => () => {
      const partnerVideo = partnerVideoRef.current;
      if (partnerVideo !== null) {
        activeMediaConsumersRef.current.delete(partnerVideo);
      }
      partnerVideo?.pause();
      partnerVideo?.removeAttribute('src');
      partnerVideo?.load();
      partnerVideoRef.current = null;
      partnerDecoderRef.current = null;
      if (partnerCanvasRef.current !== null) {
        partnerCanvasRef.current.width = 0;
        partnerCanvasRef.current.height = 0;
      }
      partnerCanvasRef.current = null;
      clipFrameCacheRef.current.clear();
      clipFrameCacheBytesRef.current = 0;
      partnerStillSourceUrlRef.current.clear();
      recordPreviewResourceReleased(
        'partner-decoder',
        `${previewResourcePrefixRef.current}:partner`,
      );
    },
    [],
  );

  const captureTransitionPartnerFrames = useCallback(
    async (playheadUs: number, epoch: number): Promise<void> => {
      const hidden = hiddenClipIds(session.timelineProject, session.visualProject);
      const pair = resolvePreviewTransition(
        session.visualProject,
        session.timelineProject,
        playheadUs,
        hidden,
      );
      const transition =
        pair?.transition ??
        activeTransitionAt(
          session.visualProject,
          playheadUs,
          transitionClipTimes(session.timelineProject),
          hidden,
        );
      if (transition === undefined) return;
      for (const clipId of [transition.leftClipId, transition.rightClipId]) {
        const clip = pair
          ? clipId === pair.left.id
            ? pair.left
            : pair.right
          : findVideoClipById(session.timelineProject, clipId);
        if (clip === undefined) continue;
        const resolvedAssetId = playbackAssetId(session.visualProject, clip);
        const assetKind = session.visualProject.assets[resolvedAssetId]?.kind ?? clip.kind;
        const source = await mediaResolver.resolvePreview(resolvedAssetId);
        if (!playbackOperationRef.current.isCurrent(epoch)) return;
        const sourceUrl = new URL(source.url, window.location.href).href;
        if (assetKind === 'image') {
          if (
            clipFrameCacheRef.current.has(clip.id) &&
            partnerStillSourceUrlRef.current.get(clip.id) === sourceUrl
          ) {
            continue;
          }
          const bitmap = await decodeStillFrame(sourceUrl);
          if (!playbackOperationRef.current.isCurrent(epoch)) return;
          rememberClipFrame(clip.id, bitmap);
          partnerStillSourceUrlRef.current.set(clip.id, sourceUrl);
          continue;
        }
        const { video, decoder } = ensurePartnerDecoder();
        activeMediaConsumersRef.current.add(video);
        if (video.src !== sourceUrl) {
          setHtmlMediaSource(video, sourceUrl);
          await new Promise<void>((resolve, reject) => {
            const cleanup = () => {
              video.removeEventListener('loadeddata', onLoaded);
              video.removeEventListener('error', onError);
            };
            const onLoaded = () => {
              cleanup();
              resolve();
            };
            const onError = () => {
              cleanup();
              activeMediaConsumersRef.current.delete(video);
              clearMediaSource(video);
              reject(new Error(`Unable to load transition partner ${clip.assetId}`));
            };
            video.addEventListener('loadeddata', onLoaded, { once: true });
            video.addEventListener('error', onError, { once: true });
          });
        }
        if (!playbackOperationRef.current.isCurrent(epoch)) return;
        const sourceUs = sourceTimeForTransitionSample(clip, playheadUs, transition);
        await seekDetachedVideo(video, sourceUs);
        if (!playbackOperationRef.current.isCurrent(epoch)) return;
        const token = scheduler.current.requestToken();
        const frame = decoder.captureCurrentFrame(token);
        if (frame.bitmap !== undefined) rememberClipFrame(clip.id, frame.bitmap);
      }
    },
    [ensurePartnerDecoder, mediaResolver, rememberClipFrame, session],
  );

  const proxyInterruptedRef = useRef(false);
  const proxyOwnerRef = useRef({ projectId, session, revision: nativeSave?.confirmedRevision });
  proxyOwnerRef.current = { projectId, session, revision: nativeSave?.confirmedRevision };
  const changedOriginalsRef = useRef({
    projectId,
    session,
    assets: new Set<string>(),
    witnessedFolder: false,
  });
  if (
    changedOriginalsRef.current.projectId !== projectId ||
    changedOriginalsRef.current.session !== session
  )
    changedOriginalsRef.current = {
      projectId,
      session,
      assets: new Set<string>(),
      witnessedFolder: false,
    };
  const previewOriginalLeasesRef = useRef(new PreviewOriginalLeases());
  const activePreviewOriginalRef = useRef<
    | {
        projectId: string;
        assetId: string;
        key: string;
        ownerRevision: string;
        savedRevision: string;
        check(): Promise<void>;
      }
    | undefined
  >(undefined);
  const stopChangedMonitorOriginal = useCallback(
    (assetId: string) => {
      playbackOperationRef.current.begin(false);
      videoRef.current?.pause();
      replacementAudioRef.current?.pause();
      releaseMonitorProxy();
      const active = activePreviewOriginalRef.current;
      activePreviewOriginalRef.current = undefined;
      if (active?.assetId === assetId) previewOriginalLeasesRef.current.remove(active.key);
      changedOriginalsRef.current.assets.add(assetId);
      invalidateMediaResolver();
      clipFrameCacheRef.current.clear();
      clipFrameCacheBytesRef.current = 0;
      partnerStillSourceUrlRef.current.clear();
      previewOverlayPoolRef.current?.pauseAll();
      previewOverlayPoolRef.current?.invalidateResolvedUrls();
      setPreviewVideoFrame(undefined);
      setPreviewVideoFrames([]);
      stateRef.current = { ...stateRef.current, playing: false };
      setState((activeState) => ({ ...activeState, playing: false }));
      showToast(
        'The saved original changed or is unavailable. Reopen or relink it before playback.',
        'error',
      );
    },
    [invalidateMediaResolver, releaseMonitorProxy, showToast],
  );
  const stopChangedMonitorOriginalRef = useRef(stopChangedMonitorOriginal);
  stopChangedMonitorOriginalRef.current = stopChangedMonitorOriginal;
  const readNativeConfirmedRevision = nativeSave?.readConfirmedRevision;
  useLayoutEffect(() => {
    const leases = previewOriginalLeasesRef.current;
    let checking = false;
    const isCheckStillOwned = (
      active: NonNullable<typeof activePreviewOriginalRef.current>,
    ): boolean =>
      shouldTreatMonitorOriginalCheckFailureAsChanged({
        activeStillCurrent: activePreviewOriginalRef.current === active,
        activeProjectId: active.projectId,
        currentProjectId: proxyOwnerRef.current.projectId,
        activeOwnerRevision: active.ownerRevision,
        currentOwnerRevision: session.projectRevisionId,
        activeSavedRevision: active.savedRevision,
        currentSavedRevision: proxyOwnerRef.current.revision,
        liveConfirmedRevision: readNativeConfirmedRevision?.(),
      });
    const timer = setInterval(() => {
      const active = activePreviewOriginalRef.current;
      if (!active || checking || !isCheckStillOwned(active)) return;
      checking = true;
      void active
        .check()
        .catch(() => {
          if (isCheckStillOwned(active)) stopChangedMonitorOriginalRef.current(active.assetId);
        })
        .finally(() => {
          checking = false;
        });
    }, 500);
    return () => {
      clearInterval(timer);
      activePreviewOriginalRef.current = undefined;
      leases.clear();
    };
  }, [
    projectId,
    session,
    session.projectRevisionId,
    nativeSave?.confirmedRevision,
    readNativeConfirmedRevision,
  ]);
  useLayoutEffect(() => {
    const operation = playbackOperationRef.current;
    if (proxyInterruptedRef.current) {
      proxyInterruptedRef.current = false;
      stateRef.current = { ...stateRef.current, playing: false };
      setState((active) => ({ ...active, playing: false }));
    }
    return () => {
      if (proxyLeaseRef.current === undefined) return;
      proxyInterruptedRef.current = true;
      operation.begin(false);
      videoRef.current?.pause();
      replacementAudioRef.current?.pause();
      releaseMonitorProxy();
    };
  }, [
    projectId,
    nativeSave?.confirmedRevision,
    proxyPlayback,
    session,
    session.projectRevisionId,
    releaseMonitorProxy,
  ]);

  const syncMediaToPlayhead = useCallback(
    async (
      playheadUs: number,
      play: boolean,
      epoch: number,
      revisionRetryAttempt = 0,
    ): Promise<boolean> => {
      const video = videoRef.current;
      const replacementAudio = replacementAudioRef.current;
      const clock = clockRef.current;
      const decoder = decoderRef.current;
      const operation = playbackOperationRef.current;
      if (!operation.isCurrent(epoch)) return false;
      releaseMonitorProxy();
      abortPausedPreviewWaitOnly();
      audioOnlyPrepareRef.current?.abort();
      audioOnlyPrepareRef.current = null;
      if (play) {
        video?.pause();
        replacementAudio?.pause();
      }
      const composition =
        session.timelineProject.compositions[session.timelineProject.rootCompositionId];
      const hidden = hiddenClipIds(session.timelineProject, session.visualProject);
      const pair = resolvePreviewTransition(
        session.visualProject,
        session.timelineProject,
        playheadUs,
        hidden,
      );
      const transition =
        pair?.transition ??
        activeTransitionAt(
          session.visualProject,
          playheadUs,
          transitionClipTimes(session.timelineProject),
          hidden,
        );
      const activeClips = activeVideoClipsAt(
        session.timelineProject,
        playheadUs,
        session.visualProject,
      );
      const clip =
        activeClips[0] ??
        (transition !== undefined
          ? (pair?.left ??
            rootTimelineVideoClipById(session.timelineProject, transition.leftClipId))
          : undefined);
      const overlayClips =
        clip === undefined ? [] : activeClips.filter((candidate) => candidate.id !== clip.id);
      const clipAssetId =
        clip === undefined ? undefined : playbackAssetId(session.visualProject, clip);
      const clipAssetKind =
        clipAssetId === undefined ? undefined : session.visualProject.assets[clipAssetId]?.kind;
      const isVideoPlayableClip =
        clip !== undefined &&
        clip.kind === 'video' &&
        (clipAssetKind === undefined || clipAssetKind === 'video');
      // No playable video under the playhead (a gap or still-image clip): clear any prior decoded video frame.
      if (!isVideoPlayableClip) {
        activePreviewOriginalRef.current = undefined;
        previewOverlayPoolRef.current?.pauseAll();
        setPreviewVideoFrame(undefined);
        setPreviewVideoFrames([]);
        let placements: ReturnType<typeof audioOnlyPlacements>;
        try {
          placements = play
            ? audioOnlyPlacements(session.timelineProject, session.visualProject)
            : undefined;
        } catch (error) {
          if (operation.isCurrent(epoch))
            showToast(
              `Audio playback failed: ${error instanceof Error ? error.message : String(error)}`,
              'error',
            );
          return false;
        }
        const silentEndUs = silentTrackPlaybackEnd(session.timelineProject, placements);
        if (play && silentEndUs !== undefined) {
          if (playheadUs >= silentEndUs) return false;
          if (
            !operation.prepareMedia(epoch, {
              mode: 'silent',
              startMs: performance.now(),
              playheadUs,
              endUs: silentEndUs,
            }) ||
            !operation.markMediaReady(epoch)
          )
            return false;
          stateRef.current = { ...stateRef.current, playing: true, playheadUs };
          setState((current) => ({ ...current, playing: true, playheadUs }));
          window.requestAnimationFrame(() => {
            if (operation.liveMediaEpoch === epoch) playbackTickRef.current?.();
          });
          return true;
        }
        const segment = audioOnlySegment(placements, playheadUs);
        if (play && segment !== undefined && playheadUs < segment.endUs) {
          stateRef.current = { ...stateRef.current, playing: false, playheadUs: segment.startUs };
          setState((current) => ({ ...current, playing: false, playheadUs: segment.startUs }));
          const controller = new AbortController();
          audioOnlyPrepareRef.current = controller;
          try {
            ensurePreviewAudioGraph();
            const context = audioContextRef.current;
            const output = previewMixBusRef.current;
            const monitor = audioLaneMonitorRef.current;
            if (context === null || output === null || monitor === null)
              throw new Error('Audio playback is unavailable.');
            await context.resume();
            if (!operation.isCurrent(epoch)) return false;
            if (context.state !== 'running') throw new Error('Audio playback could not start.');
            const input = {
              projectId,
              timeline: session.timelineProject,
              visual: session.visualProject,
              audio: previewAudioStateRef.current,
              playheadUs: segment.startUs,
              playing: false,
              seekRevision: audioMonitorSeekRevisionRef.current,
              context,
              output,
              decode: decodeAudioLane,
            };
            await monitor.prepare(input, controller.signal, () => operation.isCurrent(epoch));
            if (!operation.isCurrent(epoch) || controller.signal.aborted) return false;
            const contextStart = monitor.startPreparedProgram(input, controller.signal, () =>
              operation.isCurrent(epoch),
            );
            if (!operation.isCurrent(epoch) || controller.signal.aborted) return false;
            if (
              !operation.prepareMedia(epoch, {
                mode: 'audio-only',
                context,
                contextStart,
                playheadUs: segment.startUs,
                endUs: segment.endUs,
              }) ||
              !operation.markMediaReady(epoch)
            )
              return false;
            stateRef.current = { ...stateRef.current, playing: true, playheadUs: segment.startUs };
            setState((current) => ({ ...current, playing: true, playheadUs: segment.startUs }));
            window.requestAnimationFrame(() => {
              if (operation.liveMediaEpoch === epoch) playbackTickRef.current?.();
            });
            return true;
          } catch (error) {
            if (operation.isCurrent(epoch) && !controller.signal.aborted)
              showToast(
                `Audio playback failed: ${error instanceof Error ? error.message : String(error)}`,
                'error',
              );
            return false;
          } finally {
            if (audioOnlyPrepareRef.current === controller) audioOnlyPrepareRef.current = null;
          }
        }
        if (play) {
          let gapSegment: ReturnType<typeof continuousNonVideoSegment>;
          try {
            gapSegment = continuousNonVideoSegment(
              session.timelineProject,
              session.visualProject,
              playheadUs,
            );
          } catch (error) {
            if (error instanceof UnsupportedClippedTimeRemapError) {
              if (operation.isCurrent(epoch)) showToast(UNSUPPORTED_PLAYBACK_MESSAGE, 'error');
              return false;
            }
            throw error;
          }
          if (gapSegment !== undefined) {
            ensurePreviewAudioGraph();
            if (audioContextRef.current?.state === 'suspended') {
              void audioContextRef.current.resume();
            }
            if (
              !operation.prepareMedia(epoch, {
                mode: 'gap',
                startMs: performance.now(),
                playheadUs: gapSegment.startUs,
                endUs: gapSegment.endUs,
                handoff: gapSegment.handoff,
              }) ||
              !operation.markMediaReady(epoch)
            )
              return false;
            stateRef.current = {
              ...stateRef.current,
              playing: true,
              playheadUs: gapSegment.startUs,
            };
            setState((current) => ({ ...current, playing: true, playheadUs: gapSegment.startUs }));
            window.requestAnimationFrame(() => {
              if (operation.liveMediaEpoch === epoch) playbackTickRef.current?.();
            });
            return true;
          }
        }
        if (transition !== undefined && clip !== undefined && !play) {
          await captureTransitionPartnerFrames(playheadUs, epoch).catch(() => undefined);
        }
        return false;
      }
      if (
        video === null ||
        replacementAudio === null ||
        clock === null ||
        composition === undefined
      )
        return false;
      const activeAssetId = playbackAssetId(session.visualProject, clip);
      const previousActiveOriginal = activePreviewOriginalRef.current;
      activePreviewOriginalRef.current = undefined;
      let reusedPausedOriginal = false;
      const asset = session.visualProject.assets[activeAssetId];
      const savedRevision = nativeSave?.readConfirmedRevision() ?? nativeSave?.confirmedRevision;
      const matchesSavedDraft = nativeSave?.matchesSavedDraft;
      const ownerRevision = session.projectRevisionId;
      const originalOwnerCurrent = () =>
        operation.isCurrent(epoch) &&
        session.projectRevisionId === ownerRevision &&
        proxyOwnerRef.current.projectId === projectId &&
        proxyOwnerRef.current.session === session &&
        proxyOwnerRef.current.revision === savedRevision &&
        (savedRevision === undefined ||
          (nativeSave?.readConfirmedRevision() ?? savedRevision) === savedRevision);
      let activeOriginal:
        | {
            projectId: string;
            assetId: string;
            key: string;
            ownerRevision: string;
            savedRevision: string;
            check(): Promise<void>;
          }
        | undefined;
      const retryIfPausedRevisionChanged = (): void => {
        if (
          !shouldRetryPausedPreviewSync({
            play,
            epochCurrent: operation.isCurrent(epoch),
            sameProjectAndSession:
              proxyOwnerRef.current.projectId === projectId &&
              proxyOwnerRef.current.session === session,
            ownerRevisionChanged: session.projectRevisionId !== ownerRevision,
            savedRevisionChanged:
              proxyOwnerRef.current.revision !== savedRevision ||
              (savedRevision !== undefined &&
                (nativeSave?.readConfirmedRevision() ?? savedRevision) !== savedRevision),
            activeOriginalClearedByRevisionChange:
              activeOriginal !== undefined && activePreviewOriginalRef.current !== activeOriginal,
            originalMarkedChanged: changedOriginalsRef.current.assets.has(activeAssetId),
            attempt: revisionRetryAttempt,
            maxAttempts: MAX_PAUSED_PREVIEW_REVISION_RETRIES,
          })
        )
          return;
        window.setTimeout(() => {
          if (
            !operation.isCurrent(epoch) ||
            operation.intendsToPlay ||
            proxyOwnerRef.current.projectId !== projectId ||
            proxyOwnerRef.current.session !== session
          )
            return;
          const retryEpoch = operation.begin(false);
          void syncMediaToPlayheadRef
            .current(stateRef.current.playheadUs, false, retryEpoch, revisionRetryAttempt + 1)
            .catch(() => undefined);
        }, 0);
      };
      let verifiedLocalPreview:
        Awaited<ReturnType<typeof mediaResolver.resolvePreview>> | undefined;
      if (
        savedRevision !== undefined &&
        matchesSavedDraft !== undefined &&
        asset?.sha256 !== undefined &&
        typeof asset.bytes === 'number' &&
        window.joyDesktop?.channels.includes('desktop.media.project.folder.export-original')
      ) {
        // A track edit can precede its autosave acknowledgement. Never reuse
        // a lease from the previous draft and skip the saved-draft check.
        const key = JSON.stringify([
          projectId,
          savedRevision,
          ownerRevision,
          activeAssetId,
          asset.sha256,
          asset.bytes,
        ]);
        if (
          !play &&
          previousActiveOriginal?.key === key &&
          !changedOriginalsRef.current.assets.has(activeAssetId) &&
          originalOwnerCurrent()
        ) {
          activeOriginal = previousActiveOriginal;
          activePreviewOriginalRef.current = previousActiveOriginal;
          reusedPausedOriginal = true;
        } else {
          // A pending open belongs to its original playback epoch, even for the same asset.
          previewOriginalLeasesRef.current.cancelPendingExcept('');
          try {
            const lease = await previewOriginalLeasesRef.current.acquire(key, async () => {
              if (
                !(await matchesSavedDraft(savedRevision, () =>
                  readCompleteEditorSessionBundle(session),
                ))
              )
                return undefined;
              if (!originalOwnerCurrent()) return undefined;
              const { openMonitorOriginal } = await import('./monitor-proxy-playback.js');
              if (!originalOwnerCurrent()) return undefined;
              return openMonitorOriginal(
                projectId,
                savedRevision,
                activeAssetId,
                asset,
                async (packagedSample) => {
                  if (!originalOwnerCurrent()) throw new Error('Playback owner changed');
                  const originals = changedOriginalsRef.current;
                  if (originals.witnessedFolder || originals.assets.has(activeAssetId))
                    throw new Error('The saved folder original is unavailable.');
                  if (!packagedSample)
                    verifiedLocalPreview =
                      await mediaResolver.resolveVerifiedLocalPreview(activeAssetId);
                },
              );
            });
            if (!originalOwnerCurrent()) {
              retryIfPausedRevisionChanged();
              return false;
            }
            if (lease !== undefined) {
              changedOriginalsRef.current.witnessedFolder = true;
              activeOriginal = {
                projectId,
                assetId: activeAssetId,
                key,
                ownerRevision,
                savedRevision,
                check: lease.check,
              };
              activePreviewOriginalRef.current = activeOriginal;
              await activeOriginal.check();
              if (!originalOwnerCurrent() || activePreviewOriginalRef.current !== activeOriginal) {
                retryIfPausedRevisionChanged();
                return false;
              }
            } else if (changedOriginalsRef.current.assets.has(activeAssetId)) {
              stopChangedMonitorOriginal(activeAssetId);
              return false;
            }
          } catch {
            if (originalOwnerCurrent()) stopChangedMonitorOriginal(activeAssetId);
            else retryIfPausedRevisionChanged();
            return false;
          }
        }
      }
      const verifyMonitorOriginal = async () => {
        if (!activeOriginal) return;
        if (!reusedPausedOriginal) {
          await activeOriginal.check();
        }
        if (!originalOwnerCurrent() || activePreviewOriginalRef.current !== activeOriginal)
          throw new Error('Playback owner changed');
      };
      let source: Awaited<ReturnType<typeof mediaResolver.resolvePreview>>;
      if (verifiedLocalPreview !== undefined) source = verifiedLocalPreview;
      else if (changedOriginalsRef.current.assets.has(activeAssetId)) {
        try {
          const revision = nativeSave?.confirmedRevision;
          if (revision === undefined) throw new Error('The saved original is unavailable.');
          const { resolveRevalidatedPreview } = await import('./monitor-proxy-playback.js');
          if (!operation.isCurrent(epoch)) return false;
          source = await resolveRevalidatedPreview({
            fork: mediaResolver.forkForProject(session.visualProject, undefined, revision),
            assetId: activeAssetId,
            resolve: () => mediaResolver.resolvePreview(activeAssetId),
            current: () =>
              operation.isCurrent(epoch) &&
              proxyOwnerRef.current.projectId === projectId &&
              proxyOwnerRef.current.session === session &&
              proxyOwnerRef.current.revision === revision,
          });
        } catch {
          if (operation.isCurrent(epoch)) {
            invalidateMediaResolver();
            previewOverlayPoolRef.current?.pauseAll();
            previewOverlayPoolRef.current?.invalidateResolvedUrls();
            setPreviewVideoFrame(undefined);
            setPreviewVideoFrames([]);
            showToast(
              'The saved original changed or is unavailable. Reopen or relink it before playback.',
              'error',
            );
          }
          return false;
        }
      } else source = await mediaResolver.resolvePreview(activeAssetId);
      if (!operation.isCurrent(epoch)) return false;
      try {
        await verifyMonitorOriginal();
      } catch {
        if (originalOwnerCurrent()) stopChangedMonitorOriginal(activeAssetId);
        else retryIfPausedRevisionChanged();
        return false;
      }
      if (activeOriginal !== undefined) changedOriginalsRef.current.assets.delete(activeAssetId);
      const revision = nativeSave?.confirmedRevision;
      const sha256 = session.visualProject.assets[activeAssetId]?.sha256;
      let proxyUrl: string | undefined;
      let originalUrl: string | undefined;
      let verifyProxy: (() => Promise<void>) | undefined;
      let invalidateProxy: (() => void) | undefined;
      let proxySignal: AbortSignal | undefined;
      // Folder proxies require a verified saved original. Unbound packaged
      // samples keep their existing reference preview when Proxy is enabled.
      if (
        play &&
        proxyPlaybackRef.current &&
        activeOriginal !== undefined &&
        clip.timeRemap === undefined &&
        clip.reversed !== true &&
        clip.playbackRate !== 0 &&
        transition === undefined &&
        revision !== undefined &&
        matchesSavedDraft !== undefined &&
        sha256 !== undefined
      ) {
        const draftRevision = session.projectRevisionId;
        const ownerCurrent = () =>
          operation.isCurrent(epoch) &&
          proxyPlaybackRef.current &&
          session.projectRevisionId === draftRevision &&
          proxyOwnerRef.current.projectId === projectId &&
          proxyOwnerRef.current.session === session &&
          proxyOwnerRef.current.revision === revision;
        const { prepareMonitorProxy } = await import('./monitor-proxy-playback.js');
        if (!ownerCurrent()) return false;
        const onInvalid = () => {
          if (!ownerCurrent()) return;
          stopChangedMonitorOriginal(activeAssetId);
        };
        invalidateProxy = onInvalid;
        const result = await prepareMonitorProxy({
          projectId,
          revision,
          assetId: activeAssetId,
          sha256,
          fork: mediaResolver.forkForProject(session.visualProject, undefined, revision),
          video,
          audio: replacementAudio,
          leaseRef: proxyLeaseRef,
          ownerCurrent,
          validate: async (fork, signal, current) => {
            await assertSavedProjectExportCurrent({
              projectId,
              revision,
              isSessionCurrent: current,
              matchesSavedDraft: (saved) =>
                matchesSavedDraft(saved, () => readCompleteEditorSessionBundle(session)),
              assertOriginalsCurrent: (s) => fork.assertExportOriginalsCurrent(s),
              signal,
            });
            await fork.assertLiveOriginalsCurrent(signal);
          },
          onInvalid,
        });
        if (result.kind === 'invalid') {
          onInvalid();
          return false;
        }
        if (result.kind === 'stale') return false;
        if (result.kind === 'ready') {
          proxyUrl = result.url;
          originalUrl = result.originalUrl;
          proxySignal = result.signal;
          verifyProxy = result.verify;
        }
      }
      const clipAudioConfig = audioState.clips[clip.id];
      const replacementAssetId =
        clipAudioConfig?.sourceAssetId !== undefined &&
        clipAudioConfig.sourceAssetId !== clip.assetId
          ? clipAudioConfig.sourceAssetId
          : undefined;
      const configuredReplacement = await resolveOptionalPlaybackSource(
        play,
        replacementAssetId,
        (assetId) => mediaResolver.resolve(assetId),
      );
      if (!operation.isCurrent(epoch)) return false;
      if (verifyProxy !== undefined) {
        try {
          await verifyProxy();
        } catch {
          invalidateProxy?.();
          return false;
        }
      }
      if (!operation.isCurrent(epoch)) return false;
      try {
        await verifyMonitorOriginal();
      } catch {
        if (originalOwnerCurrent()) stopChangedMonitorOriginal(activeAssetId);
        else retryIfPausedRevisionChanged();
        return false;
      }
      if (!operation.isCurrent(epoch) || videoRef.current !== video) return false;
      let replacementSource =
        configuredReplacement ?? (proxyUrl === undefined ? undefined : { url: originalUrl! });
      proxyAudioActiveRef.current = proxyUrl !== undefined && configuredReplacement === undefined;
      playbackDiagnostics.current.start(clip.id, 'full');
      let sourceUrl = new URL(proxyUrl ?? source.url, window.location.href).href;
      video.dataset.previewMediaKind = proxyUrl === undefined ? 'original' : 'proxy';
      if (proxyUrl === undefined) delete video.dataset.proxySourceSha256;
      else video.dataset.proxySourceSha256 = sha256;
      if (video.src !== sourceUrl) {
        forgetPreviewMediaPresentation(video);
        setHtmlMediaSource(video, sourceUrl);
        if (play) {
          const waitReady = () =>
            new Promise<void>((resolve, reject) => {
              const waitingFor = sourceUrl;
              const signal = proxySignal;
              const cleanup = () => {
                video.removeEventListener('loadeddata', onLoaded);
                video.removeEventListener('error', onError);
                signal?.removeEventListener('abort', onAbort);
              };
              const onAbort = () => {
                cleanup();
                reject(new DOMException('Playback cancelled', 'AbortError'));
              };
              const onLoaded = () => {
                cleanup();
                if (signal?.aborted || video.src !== waitingFor) {
                  reject(new DOMException('Playback cancelled', 'AbortError'));
                  return;
                }
                resolve();
              };
              const onError = () => {
                cleanup();
                reject(new Error(`Unable to load ${clip.assetId} for live playback`));
              };
              video.addEventListener('loadeddata', onLoaded, { once: true });
              video.addEventListener('error', onError, { once: true });
              signal?.addEventListener('abort', onAbort, { once: true });
              if (signal?.aborted) onAbort();
              else if (video.readyState >= 2 && video.src === waitingFor) onLoaded();
            });
          try {
            await waitReady();
          } catch (error) {
            if (proxyUrl === undefined || !operation.isCurrent(epoch)) throw error;
            try {
              await verifyProxy?.();
            } catch {
              invalidateProxy?.();
              return false;
            }
            releaseMonitorProxy();
            proxyUrl = undefined;
            verifyProxy = undefined;
            proxySignal = undefined;
            replacementSource = configuredReplacement;
            sourceUrl = new URL(source.url, window.location.href).href;
            video.dataset.previewMediaKind = 'original';
            delete video.dataset.proxySourceSha256;
            setHtmlMediaSource(video, sourceUrl);
            await waitReady();
          }
          if (!operation.isCurrent(epoch)) return false;
        }
      }
      if (replacementSource === undefined) {
        replacementAudio.pause();
        if (replacementAudio.hasAttribute('src')) {
          replacementAudio.removeAttribute('src');
          replacementAudio.load();
        }
      } else {
        const replacementUrl = new URL(replacementSource.url, window.location.href).href;
        if (replacementAudio.src !== replacementUrl && play) {
          replacementAudio.src = replacementUrl;
          await new Promise<void>((resolve, reject) => {
            const signal = proxySignal;
            const cleanup = () => {
              replacementAudio.removeEventListener('loadeddata', onLoaded);
              replacementAudio.removeEventListener('error', onError);
              signal?.removeEventListener('abort', onAbort);
            };
            const onAbort = () => {
              cleanup();
              reject(new DOMException('Playback cancelled', 'AbortError'));
            };
            const onLoaded = () => {
              cleanup();
              if (signal?.aborted || replacementAudio.src !== replacementUrl) {
                reject(new DOMException('Playback cancelled', 'AbortError'));
                return;
              }
              resolve();
            };
            const onError = () => {
              cleanup();
              reject(new Error(`Unable to load ${replacementAssetId} for live playback`));
            };
            replacementAudio.addEventListener('loadeddata', onLoaded, { once: true });
            replacementAudio.addEventListener('error', onError, { once: true });
            signal?.addEventListener('abort', onAbort, { once: true });
            if (signal?.aborted) onAbort();
            else if (replacementAudio.readyState >= 2 && replacementAudio.src === replacementUrl)
              onLoaded();
          });
          if (!operation.isCurrent(epoch)) return false;
        }
      }
      const rate = normalizePlaybackRate(clip.playbackRate);
      const sourceTimeUs = sourceTimeForTransitionSample(clip, playheadUs, transition);
      if (play) video.currentTime = sourceTimeUs / 1_000_000;
      video.playbackRate = rate === 0 ? 1 : rate;
      if (replacementSource !== undefined) {
        if (play) replacementAudio.currentTime = sourceTimeUs / 1_000_000;
        replacementAudio.playbackRate = rate === 0 ? 1 : rate;
      }
      scheduler.current.seek(sourceTimeUs);
      lastMediaTimeUsRef.current = undefined;
      lastDiagnosticsObservedUsRef.current = undefined;
      if (play) {
        try {
          await verifyMonitorOriginal();
        } catch {
          if (originalOwnerCurrent()) stopChangedMonitorOriginal(activeAssetId);
          return false;
        }
        if (verifyProxy !== undefined) {
          try {
            await verifyProxy();
          } catch {
            invalidateProxy?.();
            return false;
          }
          if (!operation.isCurrent(epoch)) return false;
        }
        const mode = livePlaybackMode(clip);
        const manual = mode === 'reverse' || mode === 'curve';
        if (!operation.prepareMedia(epoch, { clip, mode, video, sourceUrl })) return false;
        applyPreparedAudioMixRef.current(clip, playheadUs);
        video.muted = replacementSource !== undefined || manual;
        replacementAudio.muted = manual;
        if (rate === 0) {
          video.pause();
          replacementAudio.pause();
          freezeWallStartRef.current = {
            wallMs: performance.now(),
            playheadUs,
          };
          reverseWallStartRef.current = undefined;
        } else if (manual) {
          // A constant media clock cannot follow reverse or curved source time.
          video.pause();
          replacementAudio.pause();
          freezeWallStartRef.current = undefined;
          if (
            mode === 'curve' &&
            isAuthoredVideoCurveAudioCandidate(
              clip,
              asset,
              previewAudioStateRef.current.clips[clip.id],
            ) &&
            activeAssetId === clip.assetId &&
            replacementSource === undefined &&
            transition === undefined
          ) {
            const signal = operation.signalFor(epoch);
            ensurePreviewAudioGraph();
            await audioContextRef.current?.resume();
            if (!operation.isCurrent(epoch)) return false;
            const context = audioContextRef.current;
            const destination = previewGainNodeRef.current;
            if (
              !savedRevision ||
              !matchesSavedDraft ||
              !context ||
              !destination ||
              !activeOriginal
            ) {
              showToast(
                'Save the project with its original video to hear the speed curve.',
                'info',
              );
            } else {
              const resolver = mediaResolver.forkForProject(
                session.visualProject,
                undefined,
                savedRevision,
              );
              let streaming = false;
              const reportPreviewFailure = () => {
                if (!signal.aborted && operation.isCurrent(epoch) && originalOwnerCurrent())
                  showToast('Could not verify or decode curve audio. Preview is silent.', 'info');
              };
              try {
                const { startRemappedPreviewAudio } = await import('./remapped-preview-audio.js');
                signal.throwIfAborted();
                const original = await resolver.resolveForExport(activeAssetId);
                signal.throwIfAborted();
                const playback = await startRemappedPreviewAudio({
                  clip,
                  playheadUs,
                  context,
                  destination,
                  source: original,
                  revision: savedRevision,
                  signal,
                  assertCurrent: async (current) => {
                    current.throwIfAborted();
                    await verifyMonitorOriginal();
                    await resolver.assertLiveOriginalsCurrent(current);
                    if (
                      !originalOwnerCurrent() ||
                      nativeSave?.readConfirmedRevision() !== savedRevision
                    )
                      throw new Error('The saved project changed during playback preparation.');
                  },
                });
                if (playback) {
                  const scheduled = { epoch, clipId: clip.id };
                  if (!signal.aborted) scheduledCurveAudio.current = scheduled;
                  streaming = true;
                  void playback.finished.catch(reportPreviewFailure).finally(() => {
                    if (scheduledCurveAudio.current === scheduled)
                      scheduledCurveAudio.current = undefined;
                    resolver.clear();
                  });
                }
              } catch {
                reportPreviewFailure();
              } finally {
                if (!streaming) resolver.clear();
              }
              if (!operation.isCurrent(epoch)) return false;
              if (!originalOwnerCurrent()) {
                operation.begin(false);
                return false;
              }
            }
          }
          reverseWallStartRef.current = { wallMs: performance.now(), playheadUs, epoch };
        } else {
          freezeWallStartRef.current = undefined;
          reverseWallStartRef.current = undefined;
          const started = await playMediaWhenCurrent(
            operation,
            epoch,
            async () => {
              await Promise.all([
                video.play(),
                ...(replacementSource === undefined ? [] : [replacementAudio.play()]),
              ]);
            },
            () => {
              video.pause();
              replacementAudio.pause();
              previewOverlayPoolRef.current?.pauseAll();
            },
          );
          if (!started) return false;
        }
        const overlayPool = previewOverlayPoolRef.current;
        if (overlayPool !== null) {
          const visualComposition =
            session.visualProject.compositions[session.visualProject.rootCompositionId];
          const compHeight = visualComposition?.height ?? 1920;
          void overlayPool
            .syncPlaying({
              clips: overlayClips,
              playheadUs,
              getEffectiveAssetId: (overlayClip) =>
                playbackAssetId(session.visualProject, overlayClip),
              resolveSourceUrl: async (overlayClip) => {
                const effId = playbackAssetId(session.visualProject, overlayClip);
                const resolved = await mediaResolver.resolvePreview(effId);
                return {
                  url: new URL(resolved.url, window.location.href).href,
                  isProxy: false,
                  effectiveAssetId: effId,
                };
              },
              isCurrent: () => operation.isCurrent(epoch) && operation.intendsToPlay,
              nextToken: () => scheduler.current.requestToken(),
              buildFrame: (overlayClip, decoded, intrinsic, timeUs, isProxy) => {
                if (decoded.bitmap === undefined) return undefined;
                const node = videoFrameNodeFromDecoded(
                  videoClipSpecAt(
                    session.visualProject,
                    session.timelineProject,
                    overlayClip,
                    timeUs,
                    compHeight,
                    isProxy,
                  ),
                  decoded,
                  intrinsic,
                );
                rememberClipFrame(overlayClip.id, decoded.bitmap);
                return { node, bitmap: decoded.bitmap };
              },
            })
            .catch(() => undefined);
        }
        if (!operation.markMediaReady(epoch)) return false;
        // Schedule a fresh callback only after the current media/clock is ready.
        // Older callbacks carry a previous epoch and cannot advance this seek.
        window.requestAnimationFrame(() => {
          if (operation.liveMediaEpoch === epoch) playbackTickRef.current?.();
        });
      } else {
        freezeWallStartRef.current = undefined;
        reverseWallStartRef.current = undefined;
        video.pause();
        replacementAudio.pause();
        previewOverlayPoolRef.current?.pauseAll();
        const frameWaitController = new AbortController();
        pausedPreviewFrameWaitRef.current = frameWaitController;
        try {
          await seekAndWaitForPreviewMediaFrame(video, {
            signal: frameWaitController.signal,
            sourceUrl,
            expectedTimeSeconds: sourceTimeUs / 1_000_000,
          });
        } catch (reason) {
          if (
            frameWaitController.signal.aborted ||
            !operation.isCurrent(epoch) ||
            (reason instanceof Error && reason.name === 'AbortError')
          ) {
            return false;
          }
          throw reason;
        } finally {
          if (pausedPreviewFrameWaitRef.current === frameWaitController) {
            pausedPreviewFrameWaitRef.current = null;
          }
        }
        if (
          !operation.isCurrent(epoch) ||
          videoRef.current !== video ||
          decoderRef.current !== decoder ||
          video.src !== sourceUrl
        )
          return false;
        try {
          await verifyMonitorOriginal();
        } catch {
          if (originalOwnerCurrent()) stopChangedMonitorOriginal(activeAssetId);
          else retryIfPausedRevisionChanged();
          return false;
        }
        if (
          !operation.isCurrent(epoch) ||
          videoRef.current !== video ||
          decoderRef.current !== decoder ||
          video.src !== sourceUrl
        )
          return false;
        let primaryDecodedFrame: DecodedPreviewFrame | undefined;
        const visualComposition =
          session.visualProject.compositions[session.visualProject.rootCompositionId];
        const compHeight = visualComposition?.height ?? 1920;
        if (decoder !== null) {
          const token = scheduler.current.requestToken();
          const frame = decoder.captureCurrentFrame(token);
          if (frame.bitmap !== undefined) {
            const node = videoFrameNodeFromDecoded(
              videoClipSpecAt(
                session.visualProject,
                session.timelineProject,
                clip,
                playheadUs,
                compHeight,
                video.dataset.previewMediaKind === 'proxy',
              ),
              frame,
              {
                width: video.videoWidth,
                height: video.videoHeight,
              },
            );
            rememberClipFrame(clip.id, frame.bitmap);
            decoderActiveClipIdRef.current = node.id;
            primaryDecodedFrame = { node, bitmap: frame.bitmap };
          }
        }
        const overlayFrames =
          previewOverlayPoolRef.current === null
            ? []
            : await previewOverlayPoolRef.current
                .syncPaused({
                  clips: overlayClips,
                  playheadUs,
                  getEffectiveAssetId: (overlayClip) =>
                    playbackAssetId(session.visualProject, overlayClip),
                  resolveSourceUrl: async (overlayClip) => {
                    const effId = playbackAssetId(session.visualProject, overlayClip);
                    const resolved = await mediaResolver.resolvePreview(effId);
                    return {
                      url: new URL(resolved.url, window.location.href).href,
                      isProxy: false,
                      effectiveAssetId: effId,
                    };
                  },
                  isCurrent: () => operation.isCurrent(epoch),
                  nextToken: () => scheduler.current.requestToken(),
                  buildFrame: (overlayClip, decoded, intrinsic, timeUs, isProxy) => {
                    if (decoded.bitmap === undefined) return undefined;
                    const node = videoFrameNodeFromDecoded(
                      videoClipSpecAt(
                        session.visualProject,
                        session.timelineProject,
                        overlayClip,
                        timeUs,
                        compHeight,
                        isProxy,
                      ),
                      decoded,
                      intrinsic,
                    );
                    rememberClipFrame(overlayClip.id, decoded.bitmap);
                    return { node, bitmap: decoded.bitmap };
                  },
                })
                .catch(() => [] as readonly DecodedPreviewFrame[]);
        if (!operation.isCurrent(epoch)) return false;
        const combinedFrames = [
          ...(primaryDecodedFrame === undefined ? [] : [primaryDecodedFrame]),
          ...overlayFrames,
        ].sort((left, right) => left.node.zIndex - right.node.zIndex);
        setPreviewVideoFrames(combinedFrames);
        setPreviewVideoFrame(primaryDecodedFrame ?? combinedFrames[0]);
        await captureTransitionPartnerFrames(playheadUs, epoch).catch(() => undefined);
      }
      return true;
    },
    [
      abortPausedPreviewWaitOnly,
      audioState.clips,
      captureTransitionPartnerFrames,
      decodeAudioLane,
      ensurePreviewAudioGraph,
      invalidateMediaResolver,
      mediaResolver,
      nativeSave,
      projectId,
      releaseMonitorProxy,
      stopChangedMonitorOriginal,
      rememberClipFrame,
      session,
      showToast,
    ],
  );

  const seek = useCallback(
    (timeUs: number, selectedIds?: readonly string[]) => {
      audioMonitorSeekRevisionRef.current += 1;
      const operation = playbackOperationRef.current;
      const intendsToPlay = operation.intendsToPlay;
      const isPausedScrub = !stateRef.current.playing && !intendsToPlay;
      const limiterSeek = isPausedScrub ? undefined : previewMasterLimiterRef.current?.reset();
      audioOnlyPrepareRef.current?.abort();
      // Stop old media immediately; synchronization starts after the worklet
      // has acknowledged its silent gate (or failed closed).
      videoRef.current?.pause();
      replacementAudioRef.current?.pause();
      previewOverlayPoolRef.current?.pauseAll();
      scheduler.current.seek(timeUs);
      playbackDiagnostics.current.reset();
      lastMediaTimeUsRef.current = undefined;
      lastDiagnosticsObservedUsRef.current = undefined;
      // Publish the validated board selection before media synchronization reads it.
      const selection = selectedIds === undefined ? {} : { selectedIds: [...selectedIds] };
      stateRef.current = { ...stateRef.current, ...selection, playheadUs: timeUs };
      setState((current) => ({ ...current, ...selection, playheadUs: timeUs }));

      if (isPausedScrub) {
        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const inFlight = pausedScrubFlightRef.current;
        if (inFlight !== null && nowMs - inFlight.startedAtMs < 48) {
          latestPausedScrubTargetUsRef.current = timeUs;
          return;
        }
        latestPausedScrubTargetUsRef.current = undefined;
        const dispatchPausedScrub = (targetUs: number) => {
          const flight = {
            startedAtMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
          };
          pausedScrubFlightRef.current = flight;
          const epoch = operation.begin(false);
          const stopPausedSeek = () => {
            if (!operation.isCurrent(epoch)) return;
            operation.begin(false);
            videoRef.current?.pause();
            replacementAudioRef.current?.pause();
            previewOverlayPoolRef.current?.pauseAll();
            freezeWallStartRef.current = undefined;
            reverseWallStartRef.current = undefined;
            stateRef.current = { ...stateRef.current, playing: false };
            setState((current) => ({ ...current, playing: false }));
          };
          void syncMediaToPlayhead(targetUs, false, epoch)
            .catch(stopPausedSeek)
            .finally(() => {
              if (pausedScrubFlightRef.current !== flight) return;
              pausedScrubFlightRef.current = null;
              const queuedUs = latestPausedScrubTargetUsRef.current;
              latestPausedScrubTargetUsRef.current = undefined;
              if (
                queuedUs !== undefined &&
                queuedUs !== targetUs &&
                previewWorkspaceMountedRef.current &&
                videoRef.current !== null &&
                decoderRef.current !== null &&
                !stateRef.current.playing &&
                !operation.intendsToPlay
              ) {
                dispatchPausedScrub(queuedUs);
              }
            });
        };
        dispatchPausedScrub(timeUs);
        return;
      }

      pausedScrubFlightRef.current = null;
      latestPausedScrubTargetUsRef.current = undefined;
      const epoch = operation.begin(intendsToPlay);
      const stopCurrentSeek = () => {
        if (!operation.isCurrent(epoch)) return;
        operation.begin(false);
        videoRef.current?.pause();
        replacementAudioRef.current?.pause();
        previewOverlayPoolRef.current?.pauseAll();
        freezeWallStartRef.current = undefined;
        reverseWallStartRef.current = undefined;
        stateRef.current = { ...stateRef.current, playing: false };
        setState((current) => ({ ...current, playing: false }));
      };
      void (async () => {
        try {
          await limiterSeek?.ready;
          if (!operation.isCurrent(epoch)) return true;
          return await syncMediaToPlayhead(timeUs, operation.intendsToPlay, epoch);
        } finally {
          limiterSeek?.finish();
        }
      })()
        .then((ready) => {
          if (!ready && operation.isCurrent(epoch) && operation.intendsToPlay) stopCurrentSeek();
        })
        .catch(stopCurrentSeek);
    },
    [syncMediaToPlayhead],
  );
  const resyncTimelineMedia = useCallback(() => {
    pausedScrubFlightRef.current = null;
    latestPausedScrubTargetUsRef.current = undefined;
    const current = stateRef.current;
    const operation = playbackOperationRef.current;
    const shouldPlay = operation.intendsToPlay;
    const epoch = operation.begin(shouldPlay);
    reverseFrameInFlightRef.current = undefined;
    void syncMediaToPlayhead(current.playheadUs, shouldPlay, epoch)
      .then((ready) => {
        if (!operation.isCurrent(epoch)) return;
        if (!ready) {
          operation.begin(false);
          videoRef.current?.pause();
          replacementAudioRef.current?.pause();
          freezeWallStartRef.current = undefined;
          reverseWallStartRef.current = undefined;
          stateRef.current = { ...stateRef.current, playing: false };
          setState((active) => ({ ...active, playing: false }));
          return;
        }
        // The current synchronization owns the ready-epoch wakeup.
      })
      .catch(() => {
        if (!operation.isCurrent(epoch)) return;
        operation.begin(false);
        videoRef.current?.pause();
        replacementAudioRef.current?.pause();
        freezeWallStartRef.current = undefined;
        reverseWallStartRef.current = undefined;
        stateRef.current = { ...stateRef.current, playing: false };
        setState((active) => ({ ...active, playing: false }));
      });
  }, [syncMediaToPlayhead]);
  resyncTimelineMediaRef.current = resyncTimelineMedia;
  // The playhead goes back to where it was when this project was last open (once per opened project), and is
  // remembered a moment after it comes to rest; never while playing.
  const playheadRestoredRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (playheadRestoredRef.current === projectId) return;
    playheadRestoredRef.current = projectId;
    const saved = readPlayheadMemory(storage, projectId);
    if (saved !== undefined) seek(saved);
  }, [projectId, seek, storage]);
  useEffect(() => {
    if (state.playing || playheadRestoredRef.current !== projectId) return;
    const timer = window.setTimeout(
      () => writePlayheadMemory(storage, projectId, state.playheadUs),
      300,
    );
    return () => window.clearTimeout(timer);
  }, [projectId, state.playheadUs, state.playing, storage]);
  useEffect(() => {
    if (!state.playing) return;
    const video = videoRef.current;
    const decoder = decoderRef.current;
    const clock = clockRef.current;
    if (video === null || decoder === null || clock === null) return;
    let cancelled = false;
    const stopPlaybackForEpoch = (epoch: number): void => {
      const operation = playbackOperationRef.current;
      if (!operation.isCurrent(epoch)) return;
      operation.begin(false);
      video.pause();
      replacementAudioRef.current?.pause();
      previewOverlayPoolRef.current?.pauseAll();
      freezeWallStartRef.current = undefined;
      reverseWallStartRef.current = undefined;
      stateRef.current = { ...stateRef.current, playing: false };
      setState((active) => ({ ...active, playing: false }));
    };
    const currentLiveMedia = (epoch?: number) => {
      const live = playbackOperationRef.current.liveMedia;
      if (
        live === undefined ||
        !('clip' in live.owner) ||
        (epoch !== undefined && live.epoch !== epoch) ||
        live.owner.video !== video ||
        video.src !== live.owner.sourceUrl
      )
        return undefined;
      return { epoch: live.epoch, owner: live.owner };
    };
    const advancePlaybackAfterClip = (ownerEpoch: number): void => {
      const operation = playbackOperationRef.current;
      const live = currentLiveMedia(ownerEpoch);
      if (cancelled || live === undefined) return;
      const clipEndUs = live.owner.clip.startUs + live.owner.clip.durationUs;
      // Continue smoothly across empty gaps and non-video/audio clips up to
      // the true program end, and only stop (or wrap when Loop is on) at the
      // end of the entire timeline. Move the authoritative playhead before
      // loading the next media so the next frame cannot resolve the clip that
      // just finished.
      let unsupported = false;
      const nextPlayheadUs = playbackNextForProject(
        session.timelineProject,
        session.visualProject,
        clipEndUs,
        () => {
          unsupported = true;
          stopPlaybackForEpoch(ownerEpoch);
          showToast(UNSUPPORTED_PLAYBACK_MESSAGE, 'error');
        },
        { loop: monitorLoopRef.current },
      );
      if (unsupported) return;
      if (nextPlayheadUs === undefined) {
        operation.begin(false);
        video.pause();
        replacementAudioRef.current?.pause();
        previewOverlayPoolRef.current?.pauseAll();
        freezeWallStartRef.current = undefined;
        reverseWallStartRef.current = undefined;
        stateRef.current = {
          ...stateRef.current,
          playheadUs: clipEndUs,
          playing: false,
        };
        setState((active) => ({ ...active, playheadUs: clipEndUs, playing: false }));
        setRevision((revision) => revision + 1);
        return;
      }
      if (nextPlayheadUs < clipEndUs) {
        audioMonitorSeekRevisionRef.current += 1;
      }
      const epoch = operation.begin(true);
      stateRef.current = {
        ...stateRef.current,
        playheadUs: nextPlayheadUs,
        playing: true,
      };
      setState((active) => ({ ...active, playheadUs: nextPlayheadUs, playing: true }));
      void syncMediaToPlayhead(nextPlayheadUs, true, epoch)
        .then((ready) => {
          if (!operation.isCurrent(epoch) || !operation.intendsToPlay || cancelled) return;
          if (!ready) {
            stopPlaybackForEpoch(epoch);
            return;
          }
          // syncMediaToPlayhead wakes the ready epoch's frame loop.
        })
        .catch(() => {
          stopPlaybackForEpoch(epoch);
        });
    };
    const captureMappedFrame = (
      clip: VideoClip,
      reverse: { readonly wallMs: number; readonly playheadUs: number; readonly epoch: number },
    ): void => {
      const operation = playbackOperationRef.current;
      if (
        reverseFrameInFlightRef.current === reverse.epoch ||
        currentLiveMedia(reverse.epoch) === undefined ||
        !operation.intendsToPlay ||
        reverseWallStartRef.current !== reverse
      )
        return;
      const compositionTimeUs =
        reverse.playheadUs + Math.floor((performance.now() - reverse.wallMs) * 1_000);
      if (compositionTimeUs >= clip.startUs + clip.durationUs) {
        advancePlaybackAfterClip(reverse.epoch);
        return;
      }
      const sourceTimeUs = sourceTimeForTransitionSample(clip, compositionTimeUs, undefined);
      reverseFrameInFlightRef.current = reverse.epoch;
      void seekDetachedVideo(video, sourceTimeUs)
        .then(() => {
          if (
            currentLiveMedia(reverse.epoch) === undefined ||
            !operation.intendsToPlay ||
            reverseWallStartRef.current !== reverse ||
            cancelled
          )
            return;
          scheduler.current.seek(sourceTimeUs);
          const token = scheduler.current.requestToken();
          const frame = decoder.captureCurrentFrame(token);
          const visualComposition =
            session.visualProject.compositions[session.visualProject.rootCompositionId];
          const node = videoFrameNodeFromDecoded(
            videoClipSpecAt(
              session.visualProject,
              session.timelineProject,
              clip,
              compositionTimeUs,
              visualComposition?.height ?? 1920,
              video.dataset.previewMediaKind === 'proxy',
            ),
            frame,
            { width: video.videoWidth, height: video.videoHeight },
          );
          if (frame.bitmap === undefined) {
            scheduler.current.recordDecodedFrame(token, false, false);
            playbackDiagnostics.current.recordDecodeMiss();
          } else {
            rememberClipFrame(clip.id, frame.bitmap);
            decoderActiveClipIdRef.current = node.id;
            const primaryFrame: DecodedPreviewFrame = { node, bitmap: frame.bitmap };
            const overlayPool = previewOverlayPoolRef.current;
            const overlayClips = activeVideoClipsAt(
              session.timelineProject,
              compositionTimeUs,
              session.visualProject,
            ).filter((candidate) => candidate.id !== clip.id);
            const compHeight = visualComposition?.height ?? 1920;
            const overlayFrames =
              overlayPool === null
                ? []
                : overlayPool.capturePlayingTick({
                    clips: overlayClips,
                    compositionTimeUs,
                    getEffectiveAssetId: (overlayClip) =>
                      playbackAssetId(session.visualProject, overlayClip),
                    resolveSourceUrl: async (overlayClip) => {
                      const effId = playbackAssetId(session.visualProject, overlayClip);
                      const resolved = await mediaResolver.resolvePreview(effId);
                      return {
                        url: new URL(resolved.url, window.location.href).href,
                        isProxy: false,
                        effectiveAssetId: effId,
                      };
                    },
                    isCurrent: () =>
                      operation.isCurrent(reverse.epoch) && operation.intendsToPlay && !cancelled,
                    nextToken: () => scheduler.current.requestToken(),
                    buildFrame: (overlayClip, decoded, intrinsic, timeUs, isProxy) => {
                      if (decoded.bitmap === undefined) return undefined;
                      const overlayNode = videoFrameNodeFromDecoded(
                        videoClipSpecAt(
                          session.visualProject,
                          session.timelineProject,
                          overlayClip,
                          timeUs,
                          compHeight,
                          isProxy,
                        ),
                        decoded,
                        intrinsic,
                      );
                      rememberClipFrame(overlayClip.id, decoded.bitmap);
                      return { node: overlayNode, bitmap: decoded.bitmap };
                    },
                  });
            const combined = [primaryFrame, ...overlayFrames].sort(
              (left, right) => left.node.zIndex - right.node.zIndex,
            );
            setPreviewVideoFrames(combined);
            setPreviewVideoFrame(primaryFrame);
            scheduler.current.recordDecodedFrame(token, true, true);
            playbackDiagnostics.current.recordFrame(undefined, sourceTimeUs, performance.now());
            void captureTransitionPartnerFrames(compositionTimeUs, reverse.epoch).catch(
              () => undefined,
            );
          }
          lastMediaTimeUsRef.current = sourceTimeUs;
          stateRef.current = { ...stateRef.current, playheadUs: compositionTimeUs };
          setState((active) => ({ ...active, playheadUs: compositionTimeUs }));
          requestFrame();
        })
        .catch(() => stopPlaybackForEpoch(reverse.epoch))
        .finally(() => {
          if (reverseFrameInFlightRef.current === reverse.epoch)
            reverseFrameInFlightRef.current = undefined;
        });
    };
    const capture = (
      epoch: number,
      frameInfo?: {
        readonly metadata?: VideoFramePresentationMetadata;
        readonly observedAtMs?: number;
      },
    ): void => {
      const live = currentLiveMedia(epoch);
      if (cancelled || !stateRef.current.playing || live === undefined || video.seeking) return;
      // Selection and timeline navigation may change while transport continues.
      // The source clock belongs to the exact clip resolved for this ready epoch.
      const { clip, mode } = live.owner;
      if (mode === 'reverse' || mode === 'curve') {
        const reverse = reverseWallStartRef.current;
        // A cold OPFS/cloud source can still be loading when the first rAF
        // arrives. Keep the manual decoder cadence alive until sync installs
        // the reverse wall clock; otherwise a single early frame would leave
        // playback visibly "playing" but permanently stalled.
        if (reverse === undefined || reverseFrameInFlightRef.current === epoch) {
          requestFrame();
          return;
        }
        captureMappedFrame(clip, reverse);
        return;
      }
      let compositionTimeUs: number;
      let sourceTimeUs: number;
      if (mode === 'freeze') {
        const freeze = freezeWallStartRef.current;
        if (freeze === undefined) {
          freezeWallStartRef.current = {
            wallMs: performance.now(),
            playheadUs: stateRef.current.playheadUs,
          };
          compositionTimeUs = stateRef.current.playheadUs;
        } else {
          compositionTimeUs =
            freeze.playheadUs + Math.floor((performance.now() - freeze.wallMs) * 1_000);
        }
        sourceTimeUs = clip.sourceInUs;
      } else {
        sourceTimeUs = clock.timeUs;
        compositionTimeUs = playheadForSourceTime(clip, sourceTimeUs, stateRef.current.playheadUs);
      }
      if (compositionTimeUs >= clip.startUs + clip.durationUs) {
        advancePlaybackAfterClip(epoch);
        return;
      }
      const token = scheduler.current.requestToken();
      const frame = decoder.captureCurrentFrame(token);
      const observedAtUs = Math.round((frameInfo?.observedAtMs ?? performance.now()) * 1_000);
      const previousObservedAtUs = lastDiagnosticsObservedUsRef.current;
      if (previousObservedAtUs !== undefined && observedAtUs - previousObservedAtUs > 250_000) {
        playbackDiagnostics.current.beginStall(previousObservedAtUs);
        playbackDiagnostics.current.endStall(observedAtUs);
      }
      lastDiagnosticsObservedUsRef.current = observedAtUs;
      const visualComposition =
        session.visualProject.compositions[session.visualProject.rootCompositionId];
      const clipSpec = videoClipSpecAt(
        session.visualProject,
        session.timelineProject,
        clip,
        compositionTimeUs,
        visualComposition?.height ?? 1920,
        video.dataset.previewMediaKind === 'proxy',
      );
      const node = videoFrameNodeFromDecoded(clipSpec, frame, {
        width: video.videoWidth,
        height: video.videoHeight,
      });
      if (frame.bitmap === undefined) {
        scheduler.current.recordDecodedFrame(token, false, false);
        playbackDiagnostics.current.recordDecodeMiss();
      } else {
        rememberClipFrame(clip.id, frame.bitmap);
        decoderActiveClipIdRef.current = node.id;
        const primaryFrame: DecodedPreviewFrame = { node, bitmap: frame.bitmap };
        const overlayPool = previewOverlayPoolRef.current;
        const overlayClips = activeVideoClipsAt(
          session.timelineProject,
          compositionTimeUs,
          session.visualProject,
        ).filter((candidate) => candidate.id !== clip.id);
        const compHeight = visualComposition?.height ?? 1920;
        const overlayFrames =
          overlayPool === null
            ? []
            : overlayPool.capturePlayingTick({
                clips: overlayClips,
                compositionTimeUs,
                getEffectiveAssetId: (overlayClip) =>
                  playbackAssetId(session.visualProject, overlayClip),
                resolveSourceUrl: async (overlayClip) => {
                  const effId = playbackAssetId(session.visualProject, overlayClip);
                  const resolved = await mediaResolver.resolvePreview(effId);
                  return {
                    url: new URL(resolved.url, window.location.href).href,
                    isProxy: false,
                    effectiveAssetId: effId,
                  };
                },
                isCurrent: () =>
                  playbackOperationRef.current.isCurrent(epoch) &&
                  playbackOperationRef.current.intendsToPlay &&
                  !cancelled,
                nextToken: () => scheduler.current.requestToken(),
                buildFrame: (overlayClip, decoded, intrinsic, timeUs, isProxy) => {
                  if (decoded.bitmap === undefined) return undefined;
                  const overlayNode = videoFrameNodeFromDecoded(
                    videoClipSpecAt(
                      session.visualProject,
                      session.timelineProject,
                      overlayClip,
                      timeUs,
                      compHeight,
                      isProxy,
                    ),
                    decoded,
                    intrinsic,
                  );
                  rememberClipFrame(overlayClip.id, decoded.bitmap);
                  return { node: overlayNode, bitmap: decoded.bitmap };
                },
              });
        const combined = [primaryFrame, ...overlayFrames].sort(
          (left, right) => left.node.zIndex - right.node.zIndex,
        );
        setPreviewVideoFrames(combined);
        setPreviewVideoFrame(primaryFrame);
        const previous = lastMediaTimeUsRef.current;
        if (previous === undefined) scheduler.current.recordDecodedFrame(token, true, true);
        else scheduler.current.driveTick(clock, true, Math.max(1, sourceTimeUs - previous));
        playbackDiagnostics.current.recordFrame(
          frameInfo?.metadata,
          sourceTimeUs,
          frameInfo?.observedAtMs,
        );
        void captureTransitionPartnerFrames(compositionTimeUs, epoch).catch(() => undefined);
      }
      lastMediaTimeUsRef.current = sourceTimeUs;
      stateRef.current = { ...stateRef.current, playheadUs: compositionTimeUs };
      setState((active) => ({ ...active, playheadUs: compositionTimeUs }));
      // setState above already schedules the frame render. Bumping the global
      // revision here redraws the entire workspace a second time per video
      // frame and can turn ordinary compositor jitter into presentation drops.
      requestFrame();
    };
    let pendingFrame: { epoch: number; id: number; kind: 'video' | 'animation' } | undefined;
    const cancelPendingFrame = () => {
      if (pendingFrame === undefined) return;
      const old = pendingFrame;
      pendingFrame = undefined;
      if (old.kind === 'video') video.cancelVideoFrameCallback?.(old.id);
      else window.cancelAnimationFrame(old.id);
    };
    const requestFrame = (): void => {
      const nonVideoLive = playbackOperationRef.current.liveMedia;
      if (nonVideoLive !== undefined && !('clip' in nonVideoLive.owner)) {
        if (cancelled || pendingFrame?.epoch === nonVideoLive.epoch) return;
        cancelPendingFrame();
        const { epoch, owner } = nonVideoLive;
        const id = window.requestAnimationFrame(() => {
          if (pendingFrame?.epoch !== epoch) return;
          pendingFrame = undefined;
          if (
            cancelled ||
            !playbackOperationRef.current.isCurrent(epoch) ||
            !playbackOperationRef.current.intendsToPlay
          )
            return;
          if (owner.mode === 'audio-only' && owner.context.state !== 'running') {
            stopPlaybackForEpoch(epoch);
            showToast('Audio playback stopped because the audio device is unavailable.', 'error');
            return;
          }
          const elapsedUs =
            owner.mode === 'silent' || owner.mode === 'gap'
              ? (performance.now() - owner.startMs) * 1_000
              : (owner.context.currentTime - owner.contextStart) * 1_000_000;
          const nextUs = Math.min(
            owner.endUs,
            owner.playheadUs + Math.floor(Math.max(0, elapsedUs)),
          );
          stateRef.current = { ...stateRef.current, playheadUs: nextUs };
          setState((active) => ({ ...active, playheadUs: nextUs }));
          if (nextUs >= owner.endUs) {
            const handoffTo = (targetUs: number, wrapped: boolean) => {
              if (wrapped) audioMonitorSeekRevisionRef.current += 1;
              const nextEpoch = playbackOperationRef.current.begin(true);
              stateRef.current = { ...stateRef.current, playheadUs: targetUs, playing: true };
              setState((active) => ({ ...active, playheadUs: targetUs, playing: true }));
              void syncMediaToPlayhead(targetUs, true, nextEpoch)
                .then((ready) => {
                  if (!ready && playbackOperationRef.current.isCurrent(nextEpoch))
                    stopPlaybackForEpoch(nextEpoch);
                })
                .catch(() => stopPlaybackForEpoch(nextEpoch));
            };
            if (owner.mode === 'silent') {
              if (monitorLoopRef.current) {
                handoffTo(0, true);
                return;
              }
              stopPlaybackForEpoch(epoch);
              return;
            }
            if (owner.mode === 'gap') {
              if (owner.handoff === 'next-video') {
                handoffTo(nextUs, false);
                return;
              }
              if (monitorLoopRef.current) {
                handoffTo(0, true);
                return;
              }
              stopPlaybackForEpoch(epoch);
              return;
            }
            let programEndUs = nextUs;
            try {
              programEndUs = programPlaybackEndUs(session.timelineProject, session.visualProject);
            } catch (error) {
              if (error instanceof UnsupportedClippedTimeRemapError) {
                stopPlaybackForEpoch(epoch);
                showToast(UNSUPPORTED_PLAYBACK_MESSAGE, 'error');
                return;
              }
              throw error;
            }
            if (nextUs < programEndUs) {
              handoffTo(nextUs, false);
              return;
            }
            if (!monitorLoopRef.current) {
              stopPlaybackForEpoch(epoch);
              return;
            }
            const wrapTarget =
              audioOnlySegment(
                audioOnlyPlacements(session.timelineProject, session.visualProject),
                nextUs,
              )?.startUs ?? 0;
            handoffTo(wrapTarget, true);
          } else requestFrame();
        });
        pendingFrame = { epoch, id, kind: 'animation' };
        return;
      }
      const live = currentLiveMedia();
      if (cancelled || live === undefined) return;
      const { epoch, owner } = live;
      // A short source can finish while replacement audio's play() is pending.
      // Native EOF is a level as well as an event: check it on ready wakeup,
      // before registering a callback that may never get another video frame.
      if (shouldAdvanceReadyMediaAtEof(owner.mode, video)) {
        cancelPendingFrame();
        advancePlaybackAfterClip(epoch);
        return;
      }
      if (pendingFrame?.epoch === epoch) return;
      cancelPendingFrame();
      const deliver = (info: {
        readonly metadata?: VideoFramePresentationMetadata;
        readonly observedAtMs?: number;
      }) => {
        if (pendingFrame?.epoch !== epoch) return;
        pendingFrame = undefined;
        if (cancelled || currentLiveMedia(epoch) === undefined) return;
        if (video.seeking) {
          requestFrame();
          return;
        }
        capture(epoch, info);
      };
      // Manual modes and in-progress seeks need wall-clock callbacks; forward
      // ready media follows its actual presented-frame cadence.
      if (
        owner.mode === 'forward' &&
        !video.seeking &&
        typeof video.requestVideoFrameCallback === 'function'
      ) {
        const id = video.requestVideoFrameCallback((now, metadata) =>
          deliver({
            observedAtMs: now,
            metadata: {
              mediaTime: metadata.mediaTime,
              presentedFrames: metadata.presentedFrames,
              expectedDisplayTime: metadata.expectedDisplayTime,
            },
          }),
        );
        pendingFrame = { epoch, id, kind: 'video' };
      } else {
        const id = window.requestAnimationFrame((now) => deliver({ observedAtMs: now }));
        pendingFrame = { epoch, id, kind: 'animation' };
      }
    };
    playbackTickRef.current = requestFrame;
    const onEnded = (): void => {
      const live = currentLiveMedia();
      if (cancelled || live === undefined || !shouldAdvanceReadyMediaAtEof(live.owner.mode, video))
        return;
      cancelPendingFrame();
      advancePlaybackAfterClip(live.epoch);
    };
    video.addEventListener('ended', onEnded);
    requestFrame();
    return () => {
      cancelled = true;
      if (playbackTickRef.current !== undefined) playbackTickRef.current = undefined;
      video.removeEventListener('ended', onEnded);
      cancelPendingFrame();
    };
  }, [
    captureTransitionPartnerFrames,
    rememberClipFrame,
    session,
    pausedPlayheadUs,
    transientVisualPreview,
    controlPlaneProject,
    mediaReadyRevision,
    mediaResolver,
    state.playing,
    syncMediaToPlayhead,
    showToast,
  ]);
  const handleMediaReady = useCallback((decoder: HtmlMediaDecoder, clock: MediaClock) => {
    decoderRef.current = decoder;
    clockRef.current = clock;
    setMediaReadyRevision((revision) => revision + 1);
  }, []);
  const syncMediaToPlayheadRef = useRef(syncMediaToPlayhead);
  syncMediaToPlayheadRef.current = syncMediaToPlayhead;
  const decoderProjectIdRef = useRef<string | undefined>(undefined);
  const decoderActiveClipIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const video = videoRef.current;
    const replacementAudio = replacementAudioRef.current;
    const playbackOperation = playbackOperationRef.current;
    // Migrating the saved mixer can replace both the project and the media resolver.
    // Avoid starting a decoder against the provisional graph on the first render.
    if (!audioHydrated || video === null) return;
    const captureCanvas = document.createElement('canvas');
    // A zero-sized canvas asks the decoder to size it to the decoded media on
    // first use; this avoids treating the DOM default 300×150 as a proxy size.
    captureCanvas.width = 0;
    captureCanvas.height = 0;
    const decoder = createHtmlMediaDecoder(video, captureCanvas);
    const decoderResourceToken = `${previewResourcePrefixRef.current}:primary`;
    recordPreviewResourceCreated('primary-decoder', decoderResourceToken);
    handleMediaReady(decoder, createHtmlVideoMediaClock(video));
    const current = stateRef.current;
    const activeClip = activeVideoClipsAt(
      session.timelineProject,
      current.playheadUs,
      session.visualProject,
    )[0];
    const nextProjectId = session.visualProject.id;
    const nextClipId = activeClip?.id;
    if (
      !shouldRetainPreviewVideoFrame({
        previousProjectId: decoderProjectIdRef.current,
        nextProjectId,
        previousClipId: resolveRetainedPreviewClipId(
          previewVideoFrameRef.current?.node.id,
          decoderActiveClipIdRef.current,
        ),
        nextClipId,
      })
    ) {
      setPreviewVideoFrame(undefined);
      setPreviewVideoFrames([]);
    }
    decoderProjectIdRef.current = nextProjectId;
    decoderActiveClipIdRef.current = nextClipId;
    // Audio preparation may transiently clear the UI's playing flag. Replacing
    // the decoder invalidates its epoch without turning that wait into Pause.
    const shouldPlay = playbackOperation.intendsToPlay;
    const epoch = playbackOperation.begin(shouldPlay);
    void syncMediaToPlayheadRef
      .current(current.playheadUs, shouldPlay, epoch)
      .then((ready) => {
        if (ready || !playbackOperation.isCurrent(epoch)) return;
        playbackOperation.begin(false);
        stateRef.current = { ...stateRef.current, playing: false };
        setState((active) => ({ ...active, playing: false }));
      })
      .catch(() => {
        if (!playbackOperation.isCurrent(epoch)) return;
        playbackOperation.begin(false);
        stateRef.current = { ...stateRef.current, playing: false };
        setState((active) => ({ ...active, playing: false }));
      });
    return () => {
      abortPausedPreviewFrameWait();
      audioOnlyPrepareRef.current?.abort();
      playbackOperation.begin(playbackOperation.intendsToPlay);
      video.pause();
      replacementAudio?.pause();
      previewOverlayPoolRef.current?.dispose();
      previewOverlayPoolRef.current = new PreviewVideoOverlayPool();
      decoderRef.current = null;
      clockRef.current = null;
      forgetPreviewMediaPresentation(video);
      video.removeAttribute('src');
      video.load();
      replacementAudio?.removeAttribute('src');
      replacementAudio?.load();
      captureCanvas.width = 0;
      captureCanvas.height = 0;
      recordPreviewResourceReleased('primary-decoder', decoderResourceToken);
    };
  }, [abortPausedPreviewFrameWait, audioHydrated, handleMediaReady, mediaResolver, session]);
  const pausedResyncKeyRef = useRef<string | undefined>(undefined);
  const pausedActiveClips = activeVideoClipsAt(
    session.timelineProject,
    state.playheadUs,
    session.visualProject,
  );
  const pausedActiveClip = pausedActiveClips[0];
  const pausedActiveClipIdsKey = pausedActiveClips.map((c) => c.id).join(',');
  const pausedDisplayedClipIdsKey = previewVideoFrames.map((f) => f.node.id).join(',');
  const pausedActiveAssetId =
    pausedActiveClip === undefined
      ? undefined
      : playbackAssetId(session.visualProject, pausedActiveClip);
  const pausedActiveClipId = pausedActiveClip?.id;
  const pausedAssetOffline =
    pausedActiveAssetId !== undefined &&
    (confirmedMissingAssetIds ?? missingAssetIds).has(pausedActiveAssetId);
  useEffect(() => {
    if (pausedScrubFlightRef.current !== null) return;
    const needsResync =
      needsPausedPreviewVideoResync({
        playing: state.playing,
        audioHydrated,
        hasDecoder: videoRef.current !== null && decoderRef.current !== null,
        activeClipId: pausedActiveClipId,
        activeAssetId: pausedActiveAssetId,
        displayedClipId: previewVideoFrame?.node.id,
        isAssetOffline: pausedAssetOffline,
        isOriginalChanged:
          pausedActiveAssetId !== undefined &&
          changedOriginalsRef.current.assets.has(pausedActiveAssetId),
      }) ||
      (!state.playing &&
        audioHydrated &&
        videoRef.current !== null &&
        decoderRef.current !== null &&
        pausedActiveClips.length >= 1 &&
        !pausedAssetOffline &&
        pausedDisplayedClipIdsKey !== pausedActiveClipIdsKey);
    if (!needsResync) {
      pausedResyncKeyRef.current = undefined;
      return;
    }
    const key = JSON.stringify([
      projectId,
      session.projectRevisionId,
      nativeSave?.confirmedRevision ?? '',
      state.playheadUs,
      pausedActiveClipIdsKey,
      mediaReadyRevision,
    ]);
    if (pausedResyncKeyRef.current === key) return;
    pausedResyncKeyRef.current = key;
    resyncTimelineMedia();
  }, [
    audioHydrated,
    mediaReadyRevision,
    nativeSave?.confirmedRevision,
    pausedActiveAssetId,
    pausedActiveClipId,
    pausedActiveClipIdsKey,
    pausedActiveClips.length,
    pausedAssetOffline,
    pausedDisplayedClipIdsKey,
    previewVideoFrame?.node.id,
    projectId,
    resyncTimelineMedia,
    session.projectRevisionId,
    state.playheadUs,
    state.playing,
  ]);
  const handleProxyPlaybackChange = useCallback(
    (enabled: boolean) => {
      abortPausedPreviewFrameWait();
      const epoch = playbackOperationRef.current.begin(false);
      releaseMonitorProxy();
      videoRef.current?.pause();
      replacementAudioRef.current?.pause();
      stateRef.current = { ...stateRef.current, playing: false };
      setState((active) => ({ ...active, playing: false }));
      proxyPlaybackRef.current = enabled;
      setProxyPlayback(enabled);
      void syncMediaToPlayhead(stateRef.current.playheadUs, false, epoch).catch(() => undefined);
    },
    [abortPausedPreviewFrameWait, releaseMonitorProxy, syncMediaToPlayhead],
  );
  const togglePlayback = useCallback(() => {
    abortPausedPreviewFrameWait();
    const current = stateRef.current;
    const operation = playbackOperationRef.current;
    if (operation.intendsToPlay) {
      const pausedEpoch = operation.begin(false);
      releaseMonitorProxy();
      audioOnlyPrepareRef.current?.abort();
      videoRef.current?.pause();
      replacementAudioRef.current?.pause();
      previewOverlayPoolRef.current?.pauseAll();
      freezeWallStartRef.current = undefined;
      reverseWallStartRef.current = undefined;
      reverseFrameInFlightRef.current = undefined;
      stateRef.current = { ...current, playing: false };
      setState((active) => ({ ...active, playing: false }));
      void syncMediaToPlayhead(current.playheadUs, false, pausedEpoch).catch(() => undefined);
      return;
    }
    let audioStart: number | undefined;
    try {
      const placements = audioOnlyPlacements(session.timelineProject, session.visualProject);
      const silentEndUs = silentTrackPlaybackEnd(session.timelineProject, placements);
      if (silentEndUs !== undefined) {
        audioStart = current.playheadUs >= silentEndUs ? 0 : current.playheadUs;
      } else {
        const segment = audioOnlySegment(placements, current.playheadUs);
        if (segment !== undefined) {
          if (current.playheadUs < segment.endUs) {
            audioStart = segment.startUs;
          } else {
            const programEndUs = programPlaybackEndUs(
              session.timelineProject,
              session.visualProject,
            );
            audioStart = current.playheadUs < programEndUs ? current.playheadUs : segment.startUs;
          }
        }
      }
    } catch (error) {
      if (error instanceof UnsupportedClippedTimeRemapError) {
        operation.begin(false);
        videoRef.current?.pause();
        replacementAudioRef.current?.pause();
        freezeWallStartRef.current = undefined;
        reverseWallStartRef.current = undefined;
        stateRef.current = { ...stateRef.current, playing: false };
        setState((active) => ({ ...active, playing: false }));
        showToast(UNSUPPORTED_PLAYBACK_MESSAGE, 'error');
        return;
      }
      showToast(
        `Audio playback failed: ${error instanceof Error ? error.message : String(error)}`,
        'error',
      );
      return;
    }
    const startUs =
      audioStart ??
      playbackStartForProject(
        session.timelineProject,
        session.visualProject,
        current.playheadUs,
        () => {
          operation.begin(false);
          videoRef.current?.pause();
          replacementAudioRef.current?.pause();
          freezeWallStartRef.current = undefined;
          reverseWallStartRef.current = undefined;
          stateRef.current = { ...stateRef.current, playing: false };
          setState((active) => ({ ...active, playing: false }));
          showToast(UNSUPPORTED_PLAYBACK_MESSAGE, 'error');
        },
      );
    if (startUs === undefined) {
      operation.begin(false);
      stateRef.current = { ...current, playing: false };
      setState((active) => ({ ...active, playing: false }));
      return;
    }
    ensurePreviewAudioGraph();
    void audioContextRef.current?.resume();
    const epoch = operation.begin(true);
    scheduler.current.seek(startUs);
    stateRef.current = { ...current, playheadUs: startUs, playing: true };
    setState((active) => ({ ...active, playheadUs: startUs, playing: true }));
    void syncMediaToPlayhead(startUs, true, epoch)
      .then((ready) => {
        if (ready || !operation.isCurrent(epoch)) return;
        operation.begin(false);
        videoRef.current?.pause();
        replacementAudioRef.current?.pause();
        stateRef.current = { ...stateRef.current, playing: false };
        setState((active) => ({ ...active, playing: false }));
      })
      .catch(() => {
        if (!operation.isCurrent(epoch)) return;
        operation.begin(false);
        videoRef.current?.pause();
        replacementAudioRef.current?.pause();
        stateRef.current = { ...stateRef.current, playing: false };
        setState((active) => ({ ...active, playing: false }));
      });
  }, [
    abortPausedPreviewFrameWait,
    ensurePreviewAudioGraph,
    releaseMonitorProxy,
    session,
    showToast,
    syncMediaToPlayhead,
  ]);
  // Monitor transport (T-M10): one frame step, J K L, in and out, loop, timecode.
  const monitorRootComposition =
    session.timelineProject.compositions[session.timelineProject.rootCompositionId];
  const monitorTransport = useMonitorTransportControls({
    playheadUs: state.playheadUs,
    playing: state.playing,
    durationUs:
      monitorRootComposition === undefined
        ? 0
        : timelineEffectiveDurationUs(monitorRootComposition),
    frameRate: monitorFrameRate(monitorRootComposition?.frameRate),
    seek,
    togglePlayback,
  });
  // Key and palette handlers read the latest controls without re-subscribing.
  const monitorTransportRef = useRef(monitorTransport);
  monitorTransportRef.current = monitorTransport;
  monitorLoopRef.current = monitorTransport.loop;
  const toggleTransportPlayback = useCallback(() => {
    monitorTransportRef.current.togglePlayPause();
  }, []);
  const currentExportOwner = useCallback((): MarkedExportOwner => {
    const current = trimOwnerRef.current;
    return {
      projectId: current.projectId,
      session: current.session,
      rootId: current.session.timelineProject.rootCompositionId,
      projectRevision: current.session.projectRevisionId,
      historyRevision: current.session.historyCursorSequence,
      savedRevision: exportSaveRef.current?.readConfirmedRevision(),
    };
  }, []);
  useEffect(() => {
    setMissingExportPrompt((prompt) =>
      prompt !== undefined && !markedExportOwnerMatches(prompt.owner, currentExportOwner())
        ? undefined
        : prompt,
    );
    const batch = selectionBatchRef.current;
    if (batch !== undefined && !markedExportOwnerMatches(batch.owner, currentExportOwner())) {
      batch.controller.abort();
      selectionBatchRef.current = undefined;
      setExporting(false);
    }
  }, [
    currentExportOwner,
    projectId,
    session,
    session.timelineProject.rootCompositionId,
    session.projectRevisionId,
    session.historyCursorSequence,
    nativeSave?.confirmedRevision,
  ]);
  const monitorMarksOwnerRef = useRef({
    projectId,
    session,
    rootId: session.timelineProject.rootCompositionId,
  });
  useEffect(() => {
    const owner = monitorMarksOwnerRef.current;
    if (
      owner.projectId === projectId &&
      owner.session === session &&
      owner.rootId === session.timelineProject.rootCompositionId
    )
      return;
    monitorMarksOwnerRef.current = {
      projectId,
      session,
      rootId: session.timelineProject.rootCompositionId,
    };
    monitorTransportRef.current.clearMarks();
    setExportMarkedRange(false);
    setExportSelectedRanges(false);
  }, [projectId, session, session.timelineProject.rootCompositionId]);
  const dispatchTimeline = useCallback(
    (transaction: CommandTransaction) => {
      const prepared = prepareTimelinePresentation(
        session.visualProject,
        audioStateRef.current,
        session.timelineProject,
        transaction,
      );
      if (prepared.project !== session.visualProject) {
        session.dispatchCompound(transaction.label, {
          timeline: transaction,
          document: prepared.project,
        });
        audioStateRef.current = prepared.audio;
        setAudioStateRaw(prepared.audio);
      } else {
        session.dispatchTimeline(transaction);
      }
      invalidateAgentPreviewAfterEdit(session);
      resyncTimelineMedia();
      setRevision((revision) => revision + 1);
    },
    [resyncTimelineMedia, session],
  );
  const makeSeedTitleEditable = useCallback(
    (clipId: string) => {
      const plan = planSeedSceneClip(session.visualProject, session.timelineProject, clipId);
      if (plan === undefined) {
        showToast('This title can no longer be separated safely.', 'info');
        return;
      }
      session.dispatchCompound(plan.label, { timeline: plan.timeline, document: plan.document });
      invalidateAgentPreviewAfterEdit(session);
      resyncTimelineMedia();
      setState((current) => ({ ...current, selectedIds: [plan.clipId] }));
      setRevision((revision) => revision + 1);
      showToast('Title added as an editable timeline clip.', 'success');
    },
    [resyncTimelineMedia, session, showToast],
  );
  const dispatchTimelineAndProjectAudio = useCallback(
    (
      label: string,
      timeline: CommandTransaction,
      nextVisualProject: JoyProjectV1,
      nextAudioState: AudioState,
    ) => {
      session.dispatchCompound(label, {
        timeline,
        document: withProjectAudio(nextVisualProject, nextAudioState),
      });
      invalidateAgentPreviewAfterEdit(session);
      audioStateRef.current = nextAudioState;
      setAudioStateRaw(nextAudioState);
      resyncTimelineMedia();
      setRevision((revision) => revision + 1);
    },
    [resyncTimelineMedia, session],
  );
  const dispatchMediaPlacement = useCallback(
    (
      placements: readonly TimelineMediaPlacement[],
      transaction: CommandTransaction,
      copies: readonly TimelineClipCopy[] = [],
    ) => {
      const nextAudio = applyLiveTimelineMediaPlacement(
        session,
        audioStateRef,
        transaction,
        placements,
        copies,
      );
      invalidateAgentPreviewAfterEdit(session);
      setAudioStateRaw(nextAudio);
      resyncTimelineMedia();
      setRevision((revision) => revision + 1);
    },
    [resyncTimelineMedia, session],
  );
  const latestImportPlacementRef = useRef({ dispatchMediaPlacement, timelineTrackFlags });
  latestImportPlacementRef.current = { dispatchMediaPlacement, timelineTrackFlags };
  const libraryPlacementHostRef = useRef({
    controlPlaneProject,
    missingAssetIds: confirmedMissingAssetIds ?? missingAssetIds,
    showToast,
    importOwnerIsCurrent,
    persistFolderPublication,
    retainImportFailure,
  });
  libraryPlacementHostRef.current = {
    controlPlaneProject,
    missingAssetIds: confirmedMissingAssetIds ?? missingAssetIds,
    showToast,
    importOwnerIsCurrent,
    persistFolderPublication,
    retainImportFailure,
  };
  const libraryPlacementFolder = useMemo(
    () => createLibraryPlacementFolderAuthority(projectId),
    [projectId],
  );
  const [waveformFolderBound, setWaveformFolderBound] = useState<typeof libraryPlacementFolder>();
  useEffect(() => {
    if (!isDesktopHost()) return;
    let active = true;
    void libraryPlacementFolder.inspectFolderImport(projectId).then(() => {
      if (active && libraryPlacementFolder.isFolderBound())
        setWaveformFolderBound((previous) =>
          previous === libraryPlacementFolder ? previous : libraryPlacementFolder,
        );
    });
    return () => {
      active = false;
    };
  }, [libraryPlacementFolder, projectId]);
  const folderBoundForTimeline =
    (waveformFolderBound === libraryPlacementFolder || libraryPlacementFolder.isFolderBound()) &&
    libraryPlacementFolder.isFolderBound();
  const getProjectWaveformWitness = useCallback(
    (assetId: string): ProjectWaveformWitness | undefined => {
      if (!nativeSave || !folderBoundForTimeline) return undefined;
      const saved = nativeSave.confirmedAssets?.[assetId];
      const current = session.visualProject.assets[assetId];
      if (
        saved?.id !== assetId ||
        current?.id !== assetId ||
        current.originalIdentity !== undefined ||
        saved.originalIdentity !== undefined ||
        current.kind !== saved.kind ||
        (current.kind !== 'audio' && current.kind !== 'video') ||
        !current.sha256 ||
        !/^[a-f0-9]{64}$/.test(current.sha256) ||
        current.sha256 !== saved.sha256 ||
        current.bytes === undefined ||
        current.bytes !== saved.bytes
      )
        return undefined;
      return {
        source: {
          kind: 'project',
          projectId,
          projectAssetId: assetId,
          revision: nativeSave.confirmedRevision,
        },
        expectedHash: current.sha256,
        expectedBytes: current.bytes,
      };
    },
    [folderBoundForTimeline, nativeSave, projectId, session.visualProject.assets],
  );
  const libraryPlacementController = useMemo(
    () =>
      createLibraryFolderPlacementController(
        {
          isDesktopHost: () => isDesktopHost(),
          getDesktopBridge: () => window.joyDesktop,
          isOwnerCurrent: () => libraryPlacementHostRef.current.importOwnerIsCurrent(),
          isFolderBound: libraryPlacementFolder.isFolderBound,
          inspectFolderImport: libraryPlacementFolder.inspectFolderImport,
          getProjectId: () => projectId,
          getControlPlaneProject: () => libraryPlacementHostRef.current.controlPlaneProject,
          getClient: () => mediaControlPlaneClient,
          getOriginalAssetCache: () => originalAssetCachePromise,
          importUnboundOriginalFile: (input) => importUnboundAdditionalOriginalToProject(input),
          getEpoch: () => importOwnerRef.current.epoch,
          getWorkspacePreset: () => workspacePresetRef.current,
          getViewMode: () => viewModeRef.current,
          getActiveDestination: () => activeImportDestinationRef.current,
          getTimelineProject: () => session.timelineProject,
          getVisualProject: () => session.visualProject,
          getMissingAssetIds: () => libraryPlacementHostRef.current.missingAssetIds,
          getRootPlayheadUs: () => stateRef.current.playheadUs,
          isTrackLocked: (trackId) =>
            latestImportPlacementRef.current.timelineTrackFlags.find((flag) => flag.id === trackId)
              ?.locked === true,
          dispatchMediaPlacement: (placements, transaction) =>
            latestImportPlacementRef.current.dispatchMediaPlacement(placements, transaction),
          persistPublication: (publication, attached = false) =>
            libraryPlacementHostRef.current.persistFolderPublication(publication, attached),
          retainImportFailure: (error, displayName) =>
            libraryPlacementHostRef.current.retainImportFailure(error, displayName),
          showToast: (message, kind) => libraryPlacementHostRef.current.showToast(message, kind),
          onLibraryChanged: () => window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT)),
          onProgressStart: (controller, fileName) => {
            importProgressCoordinator.startLibraryImport(controller, fileName);
          },
          onProgressUpdate: (controller, progress, fileName) => {
            importProgressCoordinator.updateLibraryImport(controller, progress, fileName);
          },
          onProgressEnd: (controller) => {
            importProgressCoordinator.endLibraryImport(controller);
          },
        },
        { cleanupRegistry: pendingImportCleanupRegistry },
      ),
    [
      importProgressCoordinator,
      libraryPlacementFolder,
      pendingImportCleanupRegistry,
      projectId,
      session,
    ],
  );
  libraryPlacementControllerRef.current = libraryPlacementController;
  const handlePlaceGeneratedAssetOnTimeline = useCallback(
    async (assetId: string): Promise<void> => {
      notifyAssetLibraryChanged();
      if (!isDesktopHost()) {
        showToast(
          `Generated asset ${assetId} is ready in Media Library to place on the timeline.`,
          'info',
        );
        return;
      }
      const fence = libraryPlacementController.captureFence();
      if (!fence.isCurrent()) return;
      try {
        const lookedUp = await getDesktopAssetLibraryEntry(assetId);
        if (!fence.isCurrent()) return;
        const match =
          isPlaceableCatalogBrowserAsset(lookedUp.entry) && lookedUp.entry.id === assetId
            ? lookedUp.entry
            : undefined;
        if (match === undefined || !lookedUp.libraryWitness) {
          showToast(
            `Generated asset ${assetId} saved in Media Library (refresh Assets to place on timeline).`,
            'info',
          );
          return;
        }
        await libraryPlacementController.resolve(
          { witness: lookedUp.libraryWitness, asset: match },
          {
            toastOnError: true,
            fence,
            commitInQueue: async (resolved) => {
              const activeFence = resolved.fence ?? fence;
              if (!activeFence.isCurrent()) {
                if (resolved.kind === 'resolved') await resolved.rollbackAttachment?.();
                return;
              }
              if (resolved.kind === 'resolved') {
                await resolved.prepareAttachment?.();
                if (!activeFence.isCurrent()) {
                  await resolved.rollbackAttachment?.();
                  return;
                }
                try {
                  libraryPlacementController.placeAtCapturedDestination(
                    {
                      assetId: resolved.asset.id,
                      kind: resolved.asset.kind,
                      displayName: resolved.asset.displayName,
                      sha256: resolved.asset.sha256,
                      bytes: resolved.asset.bytes,
                      descriptor: resolved.asset.descriptor,
                    },
                    activeFence,
                  );
                } catch (placementError) {
                  await resolved.rollbackAttachment?.();
                  throw placementError;
                }
                resolved.markAttached?.();
                showToast(`Placed ${resolved.asset.displayName} on the timeline.`, 'info');
              }
            },
          },
        );
      } catch (error) {
        showToast(
          `Could not place generated asset: ${error instanceof Error ? error.message : String(error)}`,
          'error',
        );
      }
    },
    [libraryPlacementController, notifyAssetLibraryChanged, showToast],
  );
  useEffect(() => {
    void libraryPlacementController.retryPendingCleanups().catch(() => undefined);
  }, [libraryPlacementController]);
  const dispatchGraph = useCallback(
    (transaction: GraphTransaction) => {
      session.dispatchGraph(transaction);
      invalidateAgentPreviewAfterEdit(session);
      setRevision((revision) => revision + 1);
    },
    [session],
  );
  const dispatchArtifacts = useCallback(
    (transaction: ArtifactTransaction) => {
      session.dispatchArtifacts(transaction);
      invalidateAgentPreviewAfterEdit(session);
      setRevision((revision) => revision + 1);
    },
    [session],
  );
  // Recomputed per render rather than memoized: the session exposes stable
  // references and signals change through `setRevision`, so a memo keyed on
  // those references would go stale. It walks artifacts and nodes once.
  const dataLanes = session.graphEnabled
    ? buildDataLanes({
        artifacts: session.artifacts,
        graph: session.workflowGraph,
        creative: session.visualProject,
      })
    : undefined;
  const updateVisualProperty = useCallback(
    (
      objectId: string,
      key: 'x' | 'y' | 'scaleX' | 'scaleY' | 'rotationDeg' | 'opacity',
      value: number,
    ) => {
      const transaction: VisualObjectTransaction = {
        label: `Set ${key}`,
        commands: [{ type: 'object.setTransformProperty', payload: { objectId, key, value } }],
      };
      session.dispatchVisualObjects(transaction);
      invalidateAgentPreviewAfterEdit(session);
      setRevision((revision) => revision + 1);
    },
    [session],
  );
  const dispatchProject = useCallback(
    (transaction: VisualObjectTransaction) => {
      setTransientVisualPreview(undefined);
      session.dispatchVisualObjects(transaction);
      invalidateAgentPreviewAfterEdit(session);
      setRevision((revision) => revision + 1);
    },
    [session],
  );

  const pendingCurve = useRef<AbortController | null>(null);
  const curveSelection = state.selectedIds.length === 1 ? state.selectedIds[0] : undefined;
  const curveAtRoot = activeTimelineInstancePath.length === 0;
  useLayoutEffect(
    () => () => pendingCurve.current?.abort(),
    [session, projectId, curveSelection, curveAtRoot, editTool],
  );
  const editSpeedCurve = useCallback(
    async (trackId: string, clip: VideoClip, placement: SpeedCurvePlacement, startUs?: number) => {
      pendingCurve.current?.abort();
      const visual = session.visualProject;
      const timeline = session.timelineProject;
      const history = session.historyCursorSequence;
      const revision = nativeSave?.readConfirmedRevision();
      const asset = visual.assets[clip.assetId];
      if (!revision || !asset || !nativeSave?.matchesSavedDraft) {
        showToast('Save the project with its original video before editing speed.', 'info');
        return;
      }
      const controller = new AbortController();
      pendingCurve.current = controller;
      const { signal } = controller;
      const resolver = mediaResolver.forkForProject(visual, undefined, revision);
      try {
        const { probeSpeedSourceClocks } = await import('./speed-source-clocks.js');
        const blob = await resolver.loadExportOriginalBlob(clip.assetId, signal);
        const clocks = await probeSpeedSourceClocks(blob, signal);
        const transaction = prepareInspectorCurve(
          timeline.rootCompositionId,
          trackId,
          clip,
          asset,
          placement,
          clocks,
          startUs,
        );
        if (!transaction) return;
        if (
          !(await nativeSave.matchesSavedDraft(revision, () =>
            readCompleteEditorSessionBundle(session),
          ))
        )
          throw new Error('Wait for the project to finish saving.');
        await resolver.assertExportOriginalsCurrent(signal);
        signal.throwIfAborted();
        const owner = trimOwnerRef.current;
        if (
          owner.session !== session ||
          owner.projectId !== projectId ||
          owner.revision !== revision ||
          session.visualProject !== visual ||
          session.timelineProject !== timeline ||
          session.historyCursorSequence !== history ||
          activeTimelineInstancePathRef.current.length !== 0 ||
          latestImportPlacementRef.current.timelineTrackFlags.some(
            (row) => row.id === trackId && row.locked,
          ) ||
          stateRef.current.selectedIds.length !== 1 ||
          stateRef.current.selectedIds[0] !== clip.id
        )
          throw new Error('The project or selection changed.');
        dispatchTimeline(transaction);
      } catch (error) {
        if (!signal.aborted)
          showToast(
            `Could not change speed: ${error instanceof Error ? error.message : String(error)}`,
            'error',
          );
      } finally {
        resolver.clear();
        if (pendingCurve.current === controller) pendingCurve.current = null;
      }
    },
    [dispatchTimeline, mediaResolver, nativeSave, projectId, session, showToast],
  );

  const replaceAuthoredCurveSource = useCallback(
    async (
      trackId: string,
      clip: VideoClip,
      assetId: string,
      signal: AbortSignal,
      isCurrent: () => boolean,
    ) => {
      if (!nativeSave?.matchesSavedDraft)
        throw new Error('Save the project in its folder before replacing a speed curve source.');
      await replaceSavedCurveSource({
        session,
        projectId,
        trackId,
        clip,
        assetId,
        signal,
        isCurrent,
        readRevision: () => nativeSave.readConfirmedRevision(),
        matchesSavedDraft: (revision) =>
          nativeSave.matchesSavedDraft!(revision, () => readCompleteEditorSessionBundle(session)),
        owner: () => trimOwnerRef.current,
        instancePath: () => activeTimelineInstancePathRef.current,
        trackLocked: (id) =>
          latestImportPlacementRef.current.timelineTrackFlags.some(
            (row) => row.id === id && row.locked,
          ),
        forkResolver: (visual, revision) =>
          mediaResolver.forkForProject(visual, undefined, revision),
        dispatch: dispatchTimeline,
      });
    },
    [dispatchTimeline, mediaResolver, nativeSave, projectId, session],
  );

  const applyOriginalImageFit = useCallback(
    (clipId: string, objectId: string, mode: 'fit' | 'fill') => {
      void (async () => {
        const project = session.visualProject;
        const revision = nativeSave?.confirmedRevision;
        const object = project.visualObjects[objectId];
        const assetId = object === undefined ? undefined : drawnAssetId(project, object, clipId);
        const fit = mediaFitSelection(project, object, clipId);
        if (!fit?.requiresOriginalDimensions || fit.disabledReason || assetId === undefined) return;
        if (revision === undefined) {
          showToast(
            'Save this Desktop project with its original image before using Fit or Fill.',
            'error',
          );
          return;
        }
        const history = session.historyCursorSequence;
        const resolver = mediaResolver.forkForProject(project, undefined, revision);
        try {
          const blob = await resolver.loadExportOriginalBlob(assetId);
          const bitmap = await createImageBitmap(blob);
          const dimensions = { width: bitmap.width, height: bitmap.height };
          bitmap.close();
          await resolver.assertExportOriginalsCurrent();
          const owner = trimOwnerRef.current;
          if (
            owner.session !== session ||
            owner.projectId !== projectId ||
            owner.revision !== revision ||
            session.visualProject !== project ||
            session.historyCursorSequence !== history ||
            stateRef.current.selectedIds.length !== 1 ||
            stateRef.current.selectedIds[0] !== clipId
          )
            return;
          assertVisualObjectOwnerLocks(
            { visual: project, timeline: session.timelineProject },
            objectId,
          );
          const resolved = mediaFitSelection(project, object, clipId, dimensions);
          const transaction =
            resolved === undefined ? undefined : buildMediaFitTransaction(objectId, resolved, mode);
          if (transaction !== undefined) dispatchProject(transaction);
        } catch (error) {
          showToast(
            `Could not use the saved original for Fit or Fill: ${error instanceof Error ? error.message : String(error)}`,
            'error',
          );
        } finally {
          resolver.clear();
        }
      })();
    },
    [session, nativeSave?.confirmedRevision, mediaResolver, projectId, showToast, dispatchProject],
  );

  const replaceVisualProject = useCallback(
    (next: JoyProjectV1) => {
      setTransientVisualPreview(undefined);
      // If the edit added/changed a propertyAnimations key that a Look links,
      // mark that binding overridden in the SAME compound so one Undo reverts
      // both (R2 / GAP 1b — override marking, manual == user-directed agent).
      const before = session.visualProject.propertyAnimations ?? {};
      const after = next.propertyAnimations ?? {};
      const changedKeys = Object.keys(after).filter(
        (key) => JSON.stringify(after[key]) !== JSON.stringify(before[key]),
      );
      const nextLookInstances =
        changedKeys.length === 0
          ? session.lookInstances
          : markOverridesFromCommittedKeys(
              session.lookInstances,
              LOOK_DEFINITIONS_BY_ID,
              changedKeys,
            );
      if (nextLookInstances === session.lookInstances) {
        session.replaceVisualProject(next);
      } else {
        session.replaceVisualProjectWithLookOverrides(next, nextLookInstances);
      }
      invalidateAgentPreviewAfterEdit(session);
      setRevision((revision) => revision + 1);
    },
    [session],
  );
  const nativeSaveForFontRef = useRef(nativeSave);
  nativeSaveForFontRef.current = nativeSave;
  const fontImportActiveRef = useRef(false);
  const fontImportMountedRef = useRef(true);
  useEffect(() => {
    fontImportMountedRef.current = true;
    return () => {
      fontImportMountedRef.current = false;
    };
  }, []);
  const importTextProjectFont = useCallback(
    async (file: File, objectId: string, stillSelected: () => boolean) => {
      const { importProjectFontForTextEditor } = await import('./project-font-import.js');
      await importProjectFontForTextEditor({
        file,
        objectId,
        stillSelected,
        projectId,
        session,
        sessionRef,
        saveAuthorityRef: nativeSaveForFontRef,
        readDraft: () => readCompleteEditorSessionBundle(session),
        mountedRef: fontImportMountedRef,
        activeRef: fontImportActiveRef,
        replaceVisualProject,
        showToast,
      });
    },
    [projectId, replaceVisualProject, session, showToast],
  );
  const replaceVisualProjectAndAudio = useCallback(
    (next: JoyProjectV1, nextAudio: AudioState) => {
      session.replaceVisualProject(withProjectAudio(next, nextAudio));
      invalidateAgentPreviewAfterEdit(session);
      audioStateRef.current = nextAudio;
      setAudioStateRaw(nextAudio);
      setRevision((revision) => revision + 1);
    },
    [session],
  );

  const syncStickerBitmaps = useCallback(
    async (
      project = session.visualProject,
      targetCache = stickerImageCache,
      loadBlob = loadProjectAssetBlob,
      signal?: AbortSignal,
      imageIds?: ReadonlySet<string>,
    ) => {
      signal?.throwIfAborted();
      const mattes = readImageMatteMap(project);
      const activeStickerIds = new Set(
        Object.values(project.visualObjects)
          .filter(
            (object) =>
              object.kind === 'image' &&
              object.assetId !== undefined &&
              !isSyntheticScene3dAssetRecord(project.assets[object.assetId]) &&
              (imageIds === undefined || imageIds.has(object.id)),
          )
          .map((object) => object.id),
      );
      targetCache.clearMissing(activeStickerIds);
      const prepared = await Promise.all(
        Object.values(project.visualObjects).map(async (object) => {
          if (
            object.kind !== 'image' ||
            object.assetId === undefined ||
            (imageIds !== undefined && !imageIds.has(object.id))
          )
            return;
          const assetRecord = project.assets[object.assetId];
          if (isSyntheticScene3dAssetRecord(assetRecord)) return;
          const bitmap = await targetCache.syncObject({
            objectId: object.id,
            assetId: object.assetId,
            ...(mattes[object.id] !== undefined ? { matteAssetId: mattes[object.id] } : {}),
            crop: object.transform.crop,
            ...(assetRecord?.descriptor?.animation !== undefined
              ? { animation: assetRecord.descriptor.animation }
              : {}),
            ...(assetRecord?.descriptor?.mimeType !== undefined
              ? { mimeType: assetRecord.descriptor.mimeType }
              : {}),
            loadBlob,
            ...(signal === undefined ? {} : { signal }),
          });
          return bitmap !== undefined && bitmap.width > 0 && bitmap.height > 0
            ? object.id
            : undefined;
        }),
      );
      signal?.throwIfAborted();
      if (targetCache === stickerImageCache) setStickerTick((tick) => tick + 1);
      return new Set(prepared.filter((id): id is string => id !== undefined));
    },
    [loadProjectAssetBlob, session],
  );

  const addStickerFromAsset = useCallback(
    async (asset: {
      readonly assetId: string;
      readonly displayName?: string;
      readonly blob?: Blob;
    }) => {
      if (asset.blob !== undefined) stickerImageCache.rememberBlob(asset.assetId, asset.blob);
      const objectId = `sticker-${asset.assetId}-${Date.now().toString(36)}`;
      const clipId = `clip-${objectId}`;
      const composition =
        session.timelineProject.compositions[session.timelineProject.rootCompositionId];
      if (composition === undefined) return;
      const track =
        composition.tracks.find((item) => item.kind === 'video' && item.enabled) ??
        composition.tracks[0];
      if (track === undefined) return;
      const durationUs = 5_000_000;
      let startUs = 0;
      const sorted = [...track.clips].sort((a, b) => a.startUs - b.startUs);
      for (const existing of sorted) {
        const end = existing.startUs + existing.durationUs;
        if (startUs < end && startUs + durationUs > existing.startUs) startUs = end;
      }
      const stickerCount = Object.values(session.visualProject.visualObjects).filter(
        (item) => item.kind === 'image',
      ).length;
      const label = asset.displayName ? `Add sticker ${asset.displayName}` : 'Add sticker';
      const clip: VideoClip = {
        id: clipId,
        kind: 'video',
        assetId: asset.assetId,
        startUs,
        durationUs,
        sourceInUs: 0,
      };
      const document = buildTimelineElementDocument({
        baseProject: session.visualProject,
        clipId,
        planned: { compositionId: composition.id, trackId: track.id, clip },
        elementKind: 'image',
        source: { kind: 'object', id: objectId },
        visualObject: {
          id: objectId,
          kind: 'image',
          assetId: asset.assetId,
          transform: {
            x: 120 + stickerCount * 40,
            y: 120 + stickerCount * 40,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      });
      session.dispatchCompound(label, {
        document,
        timeline: {
          label,
          commands: [
            {
              type: 'timeline.insertClip',
              payload: { compositionId: composition.id, trackId: track.id, clip },
            },
          ],
        },
      });
      await syncStickerBitmaps();
      setState((current) => ({ ...current, selectedIds: [clipId] }));
      setRevision((revision) => revision + 1);
    },
    [session, syncStickerBitmaps],
  );

  const addJoyCode3DRender = useCallback(
    async (asset: JoyCode3DRenderAsset) => {
      // A bound folder owns its generated PNG. Only browser or verified
      // unbound projects use the control-plane / OPFS persistence callback.
      const mimeType = asset.blob.type || 'image/png';
      if (stickerImageCache.hasBlob(asset.assetId)) {
        throw new Error('This 3D render media ID already exists. Try adding the render again.');
      }
      const bridge = window.joyDesktop;
      const epoch = importOwnerRef.current.epoch;
      const editorRevision = session.projectRevisionId;
      const confirmedRevision = nativeSave?.readConfirmedRevision();
      const isCaptureOwnerCurrent = () =>
        window.joyDesktop === bridge &&
        importOwnerRef.current.epoch === epoch &&
        sessionRef.current === session &&
        session.projectRevisionId === editorRevision;
      const assertCaptureOwner = () => {
        if (!isCaptureOwnerCurrent())
          throw new Error('The project changed while adding the 3D render.');
      };
      assertCaptureOwner();
      const { addProjectThreeDRenderLayer } = await import('./three-d-folder-render.js');
      const insertion = await addProjectThreeDRenderLayer({
        session,
        ...(window.location.origin === 'joy-media-app://renderer'
          ? {
              folder: {
                projectId,
                confirmedRevision,
                blob: asset.blob,
                current: () =>
                  isCaptureOwnerCurrent() &&
                  libraryPlacementHostRef.current.importOwnerIsCurrent() &&
                  nativeApprovalPanelPropsRef.current.nativeSave?.readConfirmedRevision() ===
                    confirmedRevision,
                record: libraryPlacementHostRef.current.persistFolderPublication,
                uncertain: (error) =>
                  libraryPlacementHostRef.current.retainImportFailure(error, asset.displayName),
              },
            }
          : {}),
        playheadUs: state.playheadUs,
        token: Date.now().toString(36),
        asset: {
          assetId: asset.assetId,
          displayName: asset.displayName,
          bytes: asset.blob.size,
          mimeType,
          scene: asset.scene,
          ...(asset.sceneDocument === undefined ? {} : { sceneDocument: asset.sceneDocument }),
          ...(asset.sourceClipId === undefined ? {} : { sourceClipId: asset.sourceClipId }),
        },
        persist: async () => {
          assertCaptureOwner();
          const originalAssetCache = await originalAssetCachePromise;
          assertCaptureOwner();
          const safeOriginalCache = {
            put: (...args: Parameters<typeof originalAssetCache.put>) =>
              writeThreeDRenderOriginal(originalAssetCache, ...args),
          };
          if (controlPlaneProjectReady) {
            const generatedFile = new File([asset.blob], `${asset.assetId}.png`, {
              type: mimeType,
            });
            const persistedAsset = await importMediaFile({
              projectId: controlPlaneProject.controlPlaneProjectId,
              projectTitle: controlPlaneProject.title,
              file: generatedFile,
              displayName: asset.displayName,
              assetId: asset.assetId,
              originalAssetCache: safeOriginalCache,
              client: {
                ensureProject: (...args) => mediaControlPlaneClient.ensureProject(...args),
                registerAsset: async (...args) => {
                  try {
                    return await mediaControlPlaneClient.registerAsset(...args);
                  } catch (reason) {
                    const message = reason instanceof Error ? reason.message : String(reason);
                    if (
                      message.includes('ASSET_EXISTS') ||
                      message.includes('Asset ID is already registered')
                    ) {
                      throw new Error(
                        'This 3D render media ID already exists in the library. Try adding the render again.',
                      );
                    }
                    throw reason;
                  }
                },
                assets: (...args) => mediaControlPlaneClient.assets(...args),
                uploadAssetOriginal: (...args) =>
                  mediaControlPlaneClient.uploadAssetOriginal(...args),
              },
            });
            if (persistedAsset.id !== asset.assetId) {
              throw new Error('3D render media identity changed. Try again.');
            }
            return persistedAsset;
          }
          const assetSha256 = await sha256Hex(new Uint8Array(await asset.blob.arrayBuffer()));
          await safeOriginalCache.put(
            { assetId: asset.assetId, sha256: assetSha256, bytes: asset.blob.size, mimeType },
            asset.blob,
          );
          return { sha256: assetSha256 };
        },
        beforeDispatch: (id) => {
          assertCaptureOwner();
          claimThreeDRenderMemory(stickerImageCache, id, asset.blob);
        },
      });
      await syncStickerBitmaps();
      setState((current) => ({ ...current, selectedIds: [insertion.clipId] }));
      setRevision((revision) => revision + 1);
      showToast(
        insertion.cleanupWarning
          ? '3D render added. Staging cleanup is pending.'
          : '3D render added as an image-backed timeline layer.',
        insertion.cleanupWarning ? 'info' : 'success',
      );
      if (insertion.receiptPersistenceWarning)
        showToast(
          '3D render attached; publication receipt persistence needs reconciliation.',
          'error',
        );
    },
    [
      controlPlaneProject,
      controlPlaneProjectReady,
      nativeSave,
      projectId,
      session,
      showToast,
      state.playheadUs,
      syncStickerBitmaps,
    ],
  );

  const addTreatmentLayer = useCallback(
    (kind: TreatmentLayerKind, targetClipId: string, effect?: TreatmentLayerEffectSeed) => {
      try {
        const insertion = buildTreatmentLayerInsertion({
          timeline: session.timelineProject,
          project: session.visualProject,
          targetClipId,
          token: Date.now().toString(36),
          kind,
          ...(effect === undefined ? {} : { effect }),
        });
        session.dispatchCompound(insertion.label, {
          timeline: insertion.timeline,
          document: insertion.project,
        });
        resyncTimelineMedia();
        setState((current) => ({ ...current, selectedIds: [insertion.clipId] }));
        setRevision((revision) => revision + 1);
        const name = kind === 'effect' ? 'Effects' : kind === 'filter' ? 'Filters' : 'Adjust';
        showToast(
          `${effect === undefined ? name : effect.effectId} layer added and parented to the selected media.`,
          'success',
        );
      } catch (reason) {
        showToast(reason instanceof Error ? reason.message : String(reason), 'info');
      }
    },
    [resyncTimelineMedia, session, showToast],
  );

  const addAdjustmentLayer = useCallback(
    (targetClipId: string) => addTreatmentLayer('adjust', targetClipId),
    [addTreatmentLayer],
  );

  const addCaptionLayer = useCallback(
    (language: 'en-US' | 'fa-IR' = 'en-US') => {
      try {
        const insertion = buildCaptionLayerInsertion({
          timeline: session.timelineProject,
          project: session.visualProject,
          token: createCaptionLayerToken(),
          language,
        });
        // A new caption track is visible in the Monitor and the export at once; the CC panel's burn-in
        // switch still turns it off. (Without this a caption exists but nothing draws it.)
        const document =
          insertion.project.pluginData[CAPTION_BURN_IN_KEY] === undefined
            ? withCaptionBurnIn(insertion.project, true)
            : insertion.project;
        session.dispatchCompound(insertion.label, {
          timeline: insertion.timeline,
          document,
        });
        resyncTimelineMedia();
        setState((current) => ({ ...current, selectedIds: [insertion.clipId] }));
        setRevision((revision) => revision + 1);
        showToast('CC captions layer added to the timeline.', 'success');
      } catch (reason) {
        showToast(reason instanceof Error ? reason.message : String(reason), 'error');
      }
    },
    [resyncTimelineMedia, session, showToast],
  );

  const addHtmlSceneToSelectedClip = useCallback(
    (scenePackageId: string) => {
      const composition =
        session.timelineProject.compositions[session.timelineProject.rootCompositionId];
      if (composition === undefined) return;
      const selectedClipId = state.selectedIds[0];
      if (selectedClipId === undefined) return;
      const selection = composition.tracks
        .flatMap((track) => track.clips.map((clip) => ({ clip, track })))
        .find((item) => item.clip.id === selectedClipId);
      if (selection === undefined) return;

      const objectId = `scene-${scenePackageId.split('.').pop()}-${Date.now().toString(36)}`;
      const clipId = `clip-${objectId}`;
      const startUs = selection.clip.startUs;
      const durationUs = selection.clip.durationUs;
      const sceneCount = Object.values(session.visualProject.visualObjects).filter(
        (item) => item.kind === 'html-scene',
      ).length;

      const overlaps = (
        track: (typeof composition.tracks)[number],
        spanStart: number,
        spanDuration: number,
      ): boolean => {
        const spanEnd = spanStart + spanDuration;
        return track.clips.some((clip) => {
          const clipEnd = clip.startUs + clip.durationUs;
          return spanStart < clipEnd && spanEnd > clip.startUs;
        });
      };

      const aboveTracks = composition.tracks
        .filter(
          (track) =>
            track.kind === 'video' &&
            track.family !== 'audio' &&
            track.enabled &&
            track.order > selection.track.order &&
            !overlaps(track, startUs, durationUs),
        )
        .sort((a, b) => a.order - b.order);
      const targetExisting = aboveTracks[0];
      const order = composition.tracks.reduce((max, track) => Math.max(max, track.order), -1) + 1;
      const targetTrackId =
        targetExisting?.id ?? nextProfessionalTrackId(composition.tracks, 'visual');
      const insertClipCommand = {
        type: 'timeline.insertClip' as const,
        payload: {
          compositionId: composition.id,
          trackId: targetTrackId,
          clip: {
            id: clipId,
            kind: 'video' as const,
            assetId: `html-scene:${scenePackageId}`,
            startUs,
            durationUs,
            sourceInUs: 0,
          },
        },
      };
      const timelineCommands =
        targetExisting === undefined
          ? [
              {
                type: 'timeline.addTrack' as const,
                payload: {
                  compositionId: composition.id,
                  track: {
                    id: targetTrackId,
                    kind: 'video' as const,
                    family: 'visual' as const,
                    order,
                    enabled: true,
                    clips: [],
                  },
                },
              },
              insertClipCommand,
            ]
          : [insertClipCommand];

      const object: VisualObjectV1 = {
        id: objectId,
        kind: 'html-scene',
        scenePackageId,
        transform: {
          x: 80 + sceneCount * 40,
          y: 120,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      };
      const document = buildTimelineElementDocument({
        baseProject: session.visualProject,
        clipId,
        planned: {
          compositionId: composition.id,
          trackId: targetTrackId,
          clip: insertClipCommand.payload.clip,
        },
        elementKind: 'html-scene',
        source: { kind: 'object', id: objectId },
        visualObject: object,
      });
      const label = `Place ${findFirstPartyScene(scenePackageId)?.name ?? 'HTML scene'}`;
      session.dispatchCompound(label, {
        document,
        timeline: { label, commands: timelineCommands },
      });
      setState((current) => ({ ...current, selectedIds: [clipId] }));
      setRevision((revision) => revision + 1);
    },
    [session, state.selectedIds],
  );

  const setAudioState = useCallback(
    (next: AudioState) => {
      setTransientAudioPreview(undefined);
      commitLiveProjectAudioState(session, audioStateRef, next);
      setAudioStateRaw(next);
      setRevision((revision) => revision + 1);
    },
    [session],
  );

  const timelineClipIds = useMemo(() => {
    const kinds = readTimelineElementKindMap(session.visualProject);
    return (
      session.timelineProject.compositions[
        session.timelineProject.rootCompositionId
      ]?.tracks.flatMap((track) =>
        track.clips
          .filter((clip) => {
            const kind = timelineElementKindForClip(clip, kinds);
            return kind === 'video' || kind === 'overlay' || kind === 'audio';
          })
          .map((clip) => clip.id),
      ) ?? []
    );
  }, [session.timelineProject, session.visualProject]);
  useEffect(() => {
    // The initial state comes from the legacy key because the EditorSession is
    // created later in this component. Wait until canonical project audio has
    // hydrated before deriving clip rows; otherwise StrictMode can persist the
    // same stale migration twice during reload and invalidate an interrupted
    // export's immutable retry fingerprint.
    if (!audioHydrated) return;
    const next = ensureClipAudio(audioState, timelineClipIds);
    if (next === audioState) return;
    try {
      // For an adopted head, mixer rows are derived until an editor action saves audio.
      // Persisting defaults on open invalidates exact apply and Undo receipts.
      if (allowLegacyAudio)
        session.synchronizeVisualProject(withProjectAudio(session.visualProject, next), {
          rebaseMetadata: true,
        });
      audioStateRef.current = next;
      setAudioStateRaw(next);
    } catch (error) {
      showToast(
        `Audio metadata could not be saved: ${error instanceof Error ? error.message : String(error)}`,
        'error',
      );
    }
  }, [allowLegacyAudio, audioHydrated, audioState, session, showToast, timelineClipIds]);

  const transcribe = useCallback(
    async (documentId: string, language: 'fa-IR' | 'en-US') => {
      transcriptionControllerRef.current?.abort();
      const controller = new AbortController();
      transcriptionControllerRef.current = controller;
      const capturedProjectId = projectId;
      const capturedControlPlaneProjectId = controlPlaneProject.controlPlaneProjectId;
      const isOwnerCurrent = () =>
        !controller.signal.aborted &&
        transcriptionOwnerRef.current.projectId === capturedProjectId &&
        transcriptionOwnerRef.current.controlPlaneProjectId === capturedControlPlaneProjectId;
      const isProjectUnchanged = captureTranscriptProjectState(session);
      try {
        assertTranscriptTarget(
          session.visualProject.captionDocuments[documentId],
          documentId,
          language,
        );
        // The clip the owner selected is the one to transcribe, wherever the playhead is; with nothing
        // selected, the clip under the playhead.
        const elementKinds = readTimelineElementKindMap(session.visualProject);
        // Audio recordings are also subtitle sources when no video is under the playhead.
        // A muted or disabled track is not audible, so it is not a subtitle source either (same rule as playback).
        const mutedTrackIds = new Set(
          timelineTrackFlags.filter((track) => track.muted === true).map((track) => track.id),
        );
        const rootComposition =
          session.timelineProject.compositions[session.timelineProject.rootCompositionId];
        const selectedView = timelineCompositionView(
          session.timelineProject,
          activeTimelineCompositionId,
          activeTimelineInstancePathRef.current,
        );
        if (selectedView === undefined)
          throw new Error('The selected timeline instance is unavailable.');
        const candidates = selectedView.composition.tracks.flatMap((track) =>
          track.clips.flatMap((clip) =>
            clip.kind === 'video' &&
            (session.visualProject.assets[clip.assetId]?.kind === 'audio' ||
              session.visualProject.assets[clip.assetId]?.kind === 'video') &&
            !isControlTimelineElement(timelineElementKindForClip(clip, elementKinds))
              ? [
                  {
                    clip,
                    audible: track.enabled && track.muted !== true && !mutedTrackIds.has(track.id),
                    root: selectedView.instancePath.length === 0,
                  },
                ]
              : [],
          ),
        );
        const spokenAudioAtPlayhead = rootComposition?.tracks
          .filter((track) => track.enabled && track.muted !== true && !mutedTrackIds.has(track.id))
          .flatMap((track) => track.clips)
          .find(
            (candidate) =>
              candidate.kind === 'video' &&
              session.visualProject.assets[candidate.assetId]?.kind === 'audio' &&
              !isControlTimelineElement(timelineElementKindForClip(candidate, elementKinds)) &&
              state.playheadUs >= candidate.startUs &&
              state.playheadUs < candidate.startUs + candidate.durationUs,
          );
        const activeVideo = activeVideoClipAt(
          session.timelineProject,
          state.playheadUs,
          state.selectedIds,
          session.visualProject,
          activeTimelineInstancePathRef.current,
        );
        const clip = selectTranscriptSource(
          candidates,
          state.selectedIds,
          activeVideo?.isTrackMuted === true ? undefined : activeVideo,
          spokenAudioAtPlayhead,
        );
        if (clip === undefined || clip.kind !== 'video')
          throw new Error('Place a media clip before transcribing.');
        const source = captureContiguousTranscriptSource({
          projectId: capturedProjectId,
          controlPlaneProjectId: capturedControlPlaneProjectId,
          timeline: session.timelineProject,
          visual: session.visualProject,
          documentId,
          media: clip,
        });
        let workerSource: Parameters<typeof createTranscriptSourceAssociation>[3];
        const transcript = await transcribeReferenceCaption(
          documentId,
          language,
          mediaControlPlaneClient,
          {
            workerRequest: {
              projectId: capturedControlPlaneProjectId,
              assetId: clip.assetId,
              ...(nativeSave?.confirmedRevision === undefined
                ? {}
                : {
                    folderSource: {
                      projectId: capturedProjectId,
                      revision: nativeSave.confirmedRevision,
                    },
                  }),
              request: {
                schemaVersion: 1,
                language,
                modelId: 'faster-whisper-large-v3-turbo',
                range: {
                  startUs: source.media.clip.sourceInUs,
                  endUs: source.media.sourceEndUs,
                },
              },
            },
            signal: controller.signal,
            onWorkerSource: (source) => {
              workerSource = source;
            },
            loadMedia: async () => {
              const source = await mediaResolver.resolve(clip.assetId);
              const response = await fetch(source.url, { signal: controller.signal });
              if (!response.ok)
                throw new Error(`Unable to read ${clip.assetId} for transcription.`);
              return { media: await response.blob(), mediaType: source.mimeType };
            },
          },
        );
        if (!isOwnerCurrent()) return;
        if (!isProjectUnchanged())
          throw new Error('The project changed during transcription. Please transcribe again.');
        // Keep both source-time and caption-time evidence in the undoable replacement.
        const placed = buildSpeechCaptionCues(
          placeTranscriptOnTimeline(transcript, source.placement),
        );
        const transcriptSource = createTranscriptSourceAssociation(
          source,
          transcript,
          placed,
          workerSource,
        );
        const document = prepareTranscriptInsertion(
          session.visualProject.captionDocuments[documentId],
          { ...placed, transcriptSource },
        );
        if (!isOwnerCurrent()) return;
        const candidateVisual = {
          ...session.visualProject,
          captionDocuments: { ...session.visualProject.captionDocuments, [documentId]: document },
        };
        if (
          transcriptSourceStatus({
            projectId: capturedProjectId,
            controlPlaneProjectId: capturedControlPlaneProjectId,
            timeline: session.timelineProject,
            visual: candidateVisual,
            documentId,
          }) !== 'source-unverified'
        )
          throw new Error('The transcript source or caption changed. Please transcribe again.');
        session.dispatchVisualObjects({
          label: `Transcribe ${language}`,
          commands: [{ type: 'caption.replaceDocument', payload: { documentId, document } }],
        });
        const committedAssociation =
          session.visualProject.captionDocuments[documentId]?.transcriptSource;
        if (
          workerSource !== undefined &&
          nativeSave?.confirmedRevision !== undefined &&
          committedAssociation !== undefined
        )
          transcriptAuthorityRef.current.set(documentId, {
            session,
            projectId: capturedProjectId,
            associations: new Set([JSON.stringify(committedAssociation)]),
          });
        else transcriptAuthorityRef.current.delete(documentId);
        setTranscriptionError(undefined);
        setRevision((revision) => revision + 1);
      } catch (error) {
        if (!isOwnerCurrent()) return;
        setTranscriptionError(
          error instanceof Error ? error.message : 'Local transcription is unavailable.',
        );
      }
      if (transcriptionControllerRef.current === controller)
        transcriptionControllerRef.current = undefined;
    },
    [
      activeTimelineCompositionId,
      controlPlaneProject.controlPlaneProjectId,
      mediaResolver,
      nativeSave?.confirmedRevision,
      projectId,
      session,
      state.playheadUs,
      state.selectedIds,
      timelineTrackFlags,
    ],
  );
  const canTrimTranscriptWords = useCallback(
    (documentId: string) => {
      const authority = transcriptAuthorityRef.current.get(documentId);
      const association = session.visualProject.captionDocuments[documentId]?.transcriptSource;
      return (
        authority !== undefined &&
        authority.session === session &&
        authority.projectId === projectId &&
        association?.workerSource !== undefined &&
        authority.associations.has(JSON.stringify(association))
      );
    },
    [projectId, session],
  );

  const trimTranscriptWord = useCallback(
    async (documentId: string, wordId: string) => {
      if (wordTrimBusyRef.current) return;
      wordTrimBusyRef.current = true;
      let original: Awaited<ReturnType<typeof openSavedFolderExportOriginal>>;
      try {
        const authority = transcriptAuthorityRef.current.get(documentId);
        const revision = nativeSave?.confirmedRevision;
        const matchesSavedDraft = nativeSave?.matchesSavedDraft;
        const visual = session.visualProject;
        const timeline = session.timelineProject;
        const association = visual.captionDocuments[documentId]?.transcriptSource;
        const worker = association?.workerSource;
        if (
          !authority ||
          authority.session !== session ||
          authority.projectId !== projectId ||
          !authority.associations.has(JSON.stringify(association)) ||
          !revision ||
          !matchesSavedDraft ||
          !worker ||
          transcriptSourceStatus({
            projectId,
            controlPlaneProjectId: controlPlaneProject.controlPlaneProjectId,
            timeline,
            visual,
            documentId,
          }) !== 'source-unverified'
        )
          throw new Error('Transcribe the saved source again before trimming.');
        const asset = visual.assets[worker.assetId];
        if (
          !asset ||
          asset.sha256 !== worker.sha256 ||
          asset.bytes !== worker.bytes ||
          !(await matchesSavedDraft(revision, () => readCompleteEditorSessionBundle(session)))
        )
          throw new Error('Save the unchanged project before trimming.');
        original = await openSavedFolderExportOriginal(projectId, revision, worker.assetId, asset);
        if (!original) throw new Error('A verified saved original is required.');
        await original.assertCurrent();
        if (!(await matchesSavedDraft(revision, () => readCompleteEditorSessionBundle(session))))
          throw new Error('The project changed before trimming.');
        await original.assertCurrent();
        if (
          trimOwnerRef.current.projectId !== projectId ||
          trimOwnerRef.current.session !== session ||
          trimOwnerRef.current.revision !== revision ||
          session.visualProject !== visual ||
          session.timelineProject !== timeline ||
          transcriptionOwnerRef.current.projectId !== projectId ||
          transcriptionOwnerRef.current.controlPlaneProjectId !==
            controlPlaneProject.controlPlaneProjectId
        )
          throw new Error('The project changed before trimming.');
        const plan = buildCaptionWordRipple({
          projectId,
          controlPlaneProjectId: controlPlaneProject.controlPlaneProjectId,
          timeline,
          visual,
          documentId,
          wordId,
          token: crypto.randomUUID(),
        });
        session.dispatchCompound('Trim transcript word', {
          expectedVisualProject: visual,
          document: plan.document,
          timeline: plan.timeline,
        });
        const committedAssociation =
          session.visualProject.captionDocuments[documentId]?.transcriptSource;
        if (committedAssociation !== undefined)
          authority.associations.add(JSON.stringify(committedAssociation));
        setRevision((current) => current + 1);
        setWordTrimError(undefined);
      } catch (error) {
        setWordTrimError(error instanceof Error ? error.message : 'The word could not be trimmed.');
      } finally {
        original?.release();
        wordTrimBusyRef.current = false;
      }
    },
    [controlPlaneProject.controlPlaneProjectId, nativeSave, projectId, session],
  );

  const generateSpeech = useCallback(
    async (request: SpeechGenerationRequest) => {
      const capturedPlayheadUs = state.playheadUs;
      const capturedComposition =
        session.timelineProject.compositions[session.timelineProject.rootCompositionId];
      if (capturedComposition === undefined) throw new Error('The main timeline is unavailable.');
      const signal = request.route === 'local' ? request.options.signal : request.signal;
      const generated = await mediaControlPlaneClient.runStudioSynthesis(
        controlPlaneProject.controlPlaneProjectId,
        request,
      );
      const { audio, timing } = generated;
      if (signal.aborted || !isSpeechReferenceScopeActive())
        throw Object.assign(new Error('Generation canceled.'), { code: 'CANCELED' });
      if (!audio.type.toLowerCase().includes('wav'))
        throw new Error('The speech worker did not return WAV audio.');
      const file = new File([audio], 'Generated speech.wav', { type: 'audio/wav' });
      const asset = await importMediaFile({
        projectId: controlPlaneProject.controlPlaneProjectId,
        projectTitle: controlPlaneProject.title,
        file,
        displayName: 'Generated speech',
        client: mediaControlPlaneClient,
        originalAssetCache: originalAssetCachePromise,
      });
      if (signal.aborted || !isSpeechReferenceScopeActive())
        throw Object.assign(new Error('Generation canceled.'), { code: 'CANCELED' });
      const currentComposition =
        session.timelineProject.compositions[session.timelineProject.rootCompositionId];
      if (currentComposition === undefined) throw new Error('The main timeline is unavailable.');
      const transaction = buildSpeechVoicePlacement({
        composition: currentComposition,
        asset: {
          id: asset.id,
          kind: 'audio',
          displayName: asset.displayName,
          descriptor: asset.descriptor,
        },
        playheadUs: capturedPlayheadUs,
        lockedTrackIds: new Set(
          timelineTrackFlags.filter((track) => track.locked).map((track) => track.id),
        ),
        clipId: `speech-${asset.id}`,
      });
      dispatchTimeline(transaction);
      setRevision((revision) => revision + 1);
      return {
        availability: 'ready' as const,
        ...(timing === undefined ? {} : { timing }),
        insertionStartUs: capturedPlayheadUs,
      };
    },
    [
      controlPlaneProject.controlPlaneProjectId,
      controlPlaneProject.title,
      dispatchTimeline,
      isSpeechReferenceScopeActive,
      session,
      state.playheadUs,
      timelineTrackFlags,
    ],
  );
  const reconcileWorkerResultOperations = useCallback(() => {
    for (const record of operationLedger.list()) {
      if (record.type !== 'worker-job' || record.resultRef === undefined) continue;
      const asset = session.visualProject.assets[record.resultRef];
      const parameters = asset?.generationProvenance?.parameters;
      const parameterRecord = recordValue(parameters);
      const isApplied =
        asset?.generationProvenance?.providerId === 'local-worker' &&
        parameterRecord?.jobId === record.id;
      if (isApplied && record.status === 'review')
        operationLedger.finish(record.id, 'applied', { resultRef: record.resultRef });
      if (!isApplied && record.status === 'applied')
        operationLedger.finish(record.id, 'review', { resultRef: record.resultRef });
    }
  }, [operationLedger, session]);
  const reconcileSelection = useCallback(() => {
    setState((current) => {
      const selectedIds = reconcileTimelineSelection(session.timelineProject, current.selectedIds);
      return selectedIds.length === current.selectedIds.length
        ? current
        : { ...current, selectedIds: [...selectedIds] };
    });
  }, [session]);
  const undo = useCallback(() => {
    session.undo();
    reconcileSelection();
    const nextAudio = readProjectAudio();
    audioStateRef.current = nextAudio;
    setAudioStateRaw(nextAudio);
    reconcileWorkerResultOperations();
    setRevision((revision) => revision + 1);
  }, [readProjectAudio, reconcileSelection, reconcileWorkerResultOperations, session]);
  latestUndoTimelineRef.current = undo;
  const redo = useCallback(() => {
    session.redo();
    reconcileSelection();
    const nextAudio = readProjectAudio();
    audioStateRef.current = nextAudio;
    setAudioStateRaw(nextAudio);
    reconcileWorkerResultOperations();
    setRevision((revision) => revision + 1);
  }, [readProjectAudio, reconcileSelection, reconcileWorkerResultOperations, session]);
  const jumpToHistory = useCallback(
    (sequence: number) => {
      session.jumpToHistory(sequence);
      reconcileSelection();
      const nextAudio = readProjectAudio();
      audioStateRef.current = nextAudio;
      setAudioStateRaw(nextAudio);
      reconcileWorkerResultOperations();
      setRevision((revision) => revision + 1);
    },
    [readProjectAudio, reconcileSelection, reconcileWorkerResultOperations, session],
  );
  const [destinationGeneration] = useState(() => globalThis.crypto.randomUUID());
  const [timelineAnchors] = useState(
    () => new TimelineSurfaceAnchors(projectId, destinationGeneration),
  );
  const [timelineVisits] = useState(
    () => new WeakMap<ReturnType<typeof appAgentPresenceStore.getState>, DestinationRequest>(),
  );
  const readDestinationContext = useCallback(
    (): DestinationContext => ({
      active: importOwnerRef.current.active,
      projectId,
      generationId: destinationGeneration,
      revisionId: session.projectRevisionId,
      compositionId: activeImportDestinationRef.current.compositionId,
      occurrencePath: activeImportDestinationRef.current.instancePath,
      selectedIds: stateRef.current.selectedIds,
    }),
    [destinationGeneration, projectId, session],
  );
  const resolveTimelineAnchor = useCallback(
    (root: ParentNode | null) => {
      const visible = dockviewApiRef.current?.getPanel('timeline')?.api.isVisible;
      return timelineAnchors.resolve(
        visible ? root : null,
        readDestinationContext(),
        timelineVisits.get(appAgentPresenceStore.getState()),
      );
    },
    [readDestinationContext, timelineAnchors, timelineVisits],
  );
  const resolvePanelDestination = useCallback(
    (input: string | DestinationRequest) => {
      const current = readDestinationContext();
      const request = typeof input === 'string' ? captureDestinationRequest(input, current) : input;
      return resolveDestination(request, current);
    },
    [readDestinationContext],
  );
  const activatePanel = useCallback(
    (input: string | DestinationRequest) => {
      const resolved = resolvePanelDestination(input);
      if (resolved.status !== 'ready') return;
      const route = resolved.destination;
      const { dockPanelId } = route;
      const api = dockviewApiRef.current;
      if (api === null) return;
      // Only a known, current destination can invalidate a pending focus handoff.
      workbenchFocusRequest.current += 1;
      let panel = api.getPanel(dockPanelId);
      if (panel === undefined) {
        if (
          dockPanelId === 'agent' &&
          document.activeElement instanceof HTMLElement &&
          document.activeElement !== document.body
        ) {
          joyCodeLauncherRef.current = document.activeElement;
        }
        api.addPanel({
          id: dockPanelId,
          component: 'editor-panel',
          title: panelLabel(dockPanelId),
          minimumWidth: dockPanelMinimumWidth(dockPanelId),
          minimumHeight: DOCK_PANEL_MINIMUM_HEIGHT,
          ...(dockPanelId === 'agent'
            ? {
                position: { direction: 'right' as const },
                initialWidth:
                  Number(
                    storage.getItem(
                      joyCodeWidthKey(
                        viewModeRef.current,
                        workspacePresetRef.current,
                        isCompactWorkspace(
                          storage,
                          workspacePresetRef.current,
                          viewModeRef.current,
                        ),
                      ),
                    ),
                  ) || 300,
              }
            : seededTabPosition(api, dockPanelId)),
        });
        panel = api.getPanel(dockPanelId);
      }
      if (panel === undefined) return;
      if (route.hub === 'create' && route.toolId !== undefined) setCreateTool(route.toolId);
      if (route.hub === 'enhance' && route.toolId !== undefined) setEnhanceTool(route.toolId);
      panel.api.setActive();
      return route;
    },
    [resolvePanelDestination, storage],
  );

  const openSubjectMasking = useCallback(() => {
    activatePanel('inspector');
    setInspectorTabRequest((current) => ({
      tab: 'mask',
      serial: (current?.serial ?? 0) + 1,
    }));
  }, [activatePanel]);

  const openCompoundTimelineTab = useCallback(
    (compositionId: string, instancePath: readonly string[]) => {
      const api = dockviewApiRef.current;
      const existing = openCompoundTabsRef.current.find(
        (entry) =>
          entry.compositionId === compositionId &&
          entry.instancePath.length === instancePath.length &&
          entry.instancePath.every((id, index) => id === instancePath[index]),
      );
      if (existing !== undefined) {
        api?.getPanel(existing.panelId)?.api.setActive();
        setActiveTimelineCompositionId(compositionId, instancePath);
        return;
      }
      const usedBadges = new Set(openCompoundTabsRef.current.map((entry) => entry.badge));
      let badge = 2;
      while (usedBadges.has(badge)) badge += 1;
      const panelId = `${COMPOUND_TIMELINE_PANEL_PREFIX}${badge}`;
      const nextEntry = { panelId, badge, compositionId, instancePath: [...instancePath] };
      const nextTabs = [...openCompoundTabsRef.current, nextEntry];
      openCompoundTabsRef.current = nextTabs;
      setOpenCompoundTabs(nextTabs);
      if (api !== null) {
        const existingPanel = api.getPanel(panelId);
        if (existingPanel !== undefined) {
          existingPanel.api.setActive();
        } else {
          const timelinePanel = api.getPanel('timeline');
          api.addPanel({
            id: panelId,
            component: 'editor-panel',
            tabComponent: 'props.defaultTabComponent',
            title: 'Timeline',
            ...(timelinePanel !== undefined
              ? { position: { referencePanel: timelinePanel, direction: 'within' } }
              : {}),
          });
        }
      }
      setActiveTimelineCompositionId(compositionId, instancePath);
    },
    [setActiveTimelineCompositionId],
  );

  const [lensReveal, setLensReveal] = useState<LensRevealRequest | undefined>(undefined);
  const [animationGraphFocus, setAnimationGraphFocus] = useState<
    AnimationGraphFocusRequest | undefined
  >(undefined);
  const openAnimationGraph = useCallback(
    (objectId: string, channel: AnimatablePropertyV1) => {
      setAnimationGraphFocus({ objectId, channel, token: Date.now() });
      activatePanel('motion');
    },
    [activatePanel],
  );
  const selectClips = useCallback((clipIds: readonly string[]) => {
    setState((current) => ({ ...current, selectedIds: [...clipIds] }));
  }, []);
  const revealInFlow = useCallback(
    (clipId: string) => {
      selectClips([clipId]);
      const projection = buildDualLensProjection(
        session.timelineProject,
        session.visualProject,
        stateRef.current.playheadUs,
        session.historyEntries,
      );
      const nodeId = primaryNodeIdForClip(projection, clipId);
      setLensReveal({
        mode: 'flow',
        token: Date.now(),
        ...(nodeId === undefined ? {} : { nodeId }),
      });
      activatePanel('flow');
    },
    [activatePanel, selectClips, session],
  );
  const revealOnTimeline = useCallback(
    (clipIds: readonly string[]) => {
      if (clipIds.length === 0) return;
      selectClips(clipIds);
      activatePanel('timeline');
    },
    [activatePanel, selectClips],
  );
  useEffect(() => {
    if (session.recoveryWarnings.length === 0) return;
    showToast(
      `Recovered with ${session.recoveryWarnings.length} warning${session.recoveryWarnings.length === 1 ? '' : 's'}. Check persistence diagnostics before continuing.`,
      'error',
    );
  }, [session, showToast]);
  const bumpProjectRevision = useCallback(() => {
    invalidateAgentPreviewAfterEdit(session);
    setRevision((revision) => revision + 1);
  }, [session]);
  const commitMonitorDraft = useCallback(
    (draft: MonitorTextDraft): boolean => {
      const project = session.visualProject;
      const object = project.visualObjects[draft.object.id];
      if (draft.text === draft.originalText) return true;
      if (object?.kind !== 'text') {
        showToast('The draft title no longer exists. Copy or cancel your draft.', 'error');
        return false;
      }
      if (monitorTextValue(object) === draft.text) return true;
      if (!monitorTextSourceMatches(draft, object)) {
        showToast(
          'The title changed since editing began. Copy or cancel your draft before editing it again.',
          'error',
        );
        return false;
      }
      try {
        session.dispatchCompound('Edit text', {
          document: {
            ...project,
            updatedAt: new Date().toISOString(),
            visualObjects: {
              ...project.visualObjects,
              [object.id]: textObjectWithDraftText(object, draft.text),
            },
          },
        });
        bumpProjectRevision();
        return true;
      } catch (reason) {
        showToast(
          'Could not edit the title: ' +
            (reason instanceof Error ? reason.message : String(reason)),
          'error',
        );
        return false;
      }
    },
    [session, bumpProjectRevision, showToast],
  );
  const monitorTextDraft = useMonitorTextDraft(commitMonitorDraft);
  const protectMonitorDraftNavigation = monitorTextDraft.protectNavigation;
  const hasPendingMonitorDraft = monitorTextDraft.hasPendingDraft;
  useLayoutEffect(() => {
    // Async activation checks are passive: only explicit user navigation may hand off focus.
    workspaceNavigationGuard.current = hasPendingMonitorDraft;
    return () => {
      if (workspaceNavigationGuard.current === hasPendingMonitorDraft)
        workspaceNavigationGuard.current = undefined;
    };
  }, [workspaceNavigationGuard, hasPendingMonitorDraft]);
  const monitorDraftActive = monitorTextDraft.draft !== undefined;
  const bumpPluginRevision = useCallback(() => {
    setPluginRevision((revision) => revision + 1);
  }, []);
  const toggleKeyboardShortcuts = useCallback(() => {
    setKeyboardShortcutsOpen((open) => !open);
  }, []);
  // Choices from the Format popover (header button or monitor read-out). Each one is a
  // single undoable project change through the T-N02 helpers.
  const applyFormatCanvas = useCallback(
    (width: number, height: number, label: string, reframeMode: CanvasReframeMode = 'keep') => {
      try {
        if (applyCanvasDimensions(session, width, height, label, reframeMode))
          bumpProjectRevision();
        setExportPresetMismatch(undefined);
      } catch (reason) {
        showToast(
          `Could not change canvas: ${reason instanceof Error ? reason.message : String(reason)}`,
          'error',
        );
      }
    },
    [bumpProjectRevision, session, setExportPresetMismatch, showToast],
  );
  const applyFormatPreset = useCallback(
    (presetId: ExportPresetId, reframeMode: CanvasReframeMode = 'keep') => {
      try {
        if (applyExportPresetSelection(session, presetId, reframeMode)) bumpProjectRevision();
        setExportPresetMismatch(undefined);
      } catch (reason) {
        showToast(
          `Could not change export format: ${reason instanceof Error ? reason.message : String(reason)}`,
          'error',
        );
      }
    },
    [bumpProjectRevision, session, setExportPresetMismatch, showToast],
  );
  const requestFormatCanvas = useCallback(
    (width: number, height: number, label: string) => {
      const visualRoot =
        session.visualProject.compositions[session.visualProject.rootCompositionId];
      const timelineRoot =
        session.timelineProject.compositions[session.timelineProject.rootCompositionId];
      const source = {
        width: visualRoot?.width ?? exportCanvas.width,
        height: visualRoot?.height ?? exportCanvas.height,
      };
      const target = { width, height };
      const hasClips = timelineRoot?.tracks.some((track) => track.clips.length > 0) ?? false;
      if (shouldAskCanvasReframe(source, target, hasClips)) {
        setPendingCanvasReframe({ kind: 'canvas', source, target, width, height, label });
        return;
      }
      applyFormatCanvas(width, height, label);
    },
    [applyFormatCanvas, exportCanvas.height, exportCanvas.width, session],
  );
  const requestFormatPreset = useCallback(
    (presetId: ExportPresetId) => {
      const visualRoot =
        session.visualProject.compositions[session.visualProject.rootCompositionId];
      const source = {
        width: visualRoot?.width ?? exportCanvas.width,
        height: visualRoot?.height ?? exportCanvas.height,
      };
      const target = exportPresetCanvasSize(presetId, source);
      const timelineRoot =
        session.timelineProject.compositions[session.timelineProject.rootCompositionId];
      const hasClips = timelineRoot?.tracks.some((track) => track.clips.length > 0) ?? false;
      if (shouldAskCanvasReframe(source, target, hasClips)) {
        setPendingCanvasReframe({ kind: 'preset', source, target, presetId });
        return;
      }
      applyFormatPreset(presetId);
    },
    [applyFormatPreset, exportCanvas.height, exportCanvas.width, session],
  );
  const confirmCanvasReframe = useCallback(
    (mode: CanvasReframeMode) => {
      const pending = pendingCanvasReframe;
      if (pending === undefined) return;
      setPendingCanvasReframe(undefined);
      setCanvasReframeDefault(mode);
      writeCanvasReframePreference(window.localStorage, mode);
      if (pending.kind === 'canvas')
        applyFormatCanvas(pending.width, pending.height, pending.label, mode);
      else applyFormatPreset(pending.presetId, mode);
    },
    [applyFormatCanvas, applyFormatPreset, pendingCanvasReframe],
  );

  const ensureDockPanels = useCallback((api: DockviewApi) => {
    const addPanel = (
      id: string,
      options: {
        readonly inactive?: boolean;
        readonly position?: {
          readonly referencePanel: string;
          readonly direction: 'left' | 'right' | 'above' | 'below' | 'within';
        };
      } = {},
    ) => {
      if (api.getPanel(id) !== undefined) return;
      api.addPanel({
        id,
        component: 'editor-panel',
        title: panelLabel(id),
        inactive: options.inactive ?? true,
        minimumWidth: dockPanelMinimumWidth(id),
        minimumHeight: DOCK_PANEL_MINIMUM_HEIGHT,
        ...(options.position !== undefined ? { position: options.position } : {}),
      });
    };

    for (const panel of CORE_WORKSPACE_PANELS) {
      // Joy Code and Flow are optional: a layout without them keeps them out of
      // the dock until the user opens them from the menu or Reveal in Flow.
      if ((panel === 'agent' || panel === 'flow') && api.getPanel(panel) === undefined) continue;
      addPanel(panel, {
        inactive: true,
        ...(panel === 'flow' && api.getPanel('timeline') !== undefined
          ? { position: { referencePanel: 'timeline', direction: 'within' as const } }
          : {}),
      });
    }
  }, []);

  const applyDockLayout = useCallback(
    (api: DockviewApi, mode: EditorViewMode, preset = workspacePresetRef.current) => {
      // Applying even a reused layout supersedes any deferred keyboard handoff.
      workbenchFocusRequest.current += 1;
      // Restore a saved layout or use the current factory layout for a new workspace.
      const plan = planWorkspaceLayout(storage, preset, mode);
      const focused =
        document.activeElement instanceof HTMLElement &&
        document.activeElement.closest('.workspace') !== null
          ? document.activeElement
          : null;
      const input =
        focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement
          ? focused
          : null;
      const selection =
        input === null
          ? null
          : {
              start: input.selectionStart,
              end: input.selectionEnd,
              direction: input.selectionDirection,
              value: input.value,
            };
      applyingDockLayoutRef.current = true;
      try {
        let restoredSavedLayout = plan.restored;
        try {
          const destination = dockLayoutForReuse(normalizeDockLayoutConstraints(plan.layout));
          if (destination === undefined) throw new Error('Invalid saved dock layout');
          api.fromJSON(destination as never, { reuseExistingPanels: api.panels.length > 0 });
        } catch (error) {
          if (plan.restored) {
            // Preserve the original bytes before using a fresh layout.
            retireUnreadableWorkspaceLayout(storage, plan.key);
            restoredSavedLayout = false;
            try {
              api.fromJSON(firstRunWorkspaceLayout(preset, mode) as never, {
                reuseExistingPanels: false,
              });
            } catch (fallbackError) {
              console.warn('default dock layout rejected, falling back to a stack', fallbackError);
            }
          } else {
            console.warn('default dock layout rejected, falling back to a stack', error);
          }
        }
        // A missing panel in a saved layout can be an intentional Close panel
        // action. Repair the first-run seed, but keep saved closures durable.
        if (!restoredSavedLayout) ensureDockPanels(api);
        persistWorkspacePresetLayout(storage, preset, mode, api.toJSON());
        setJoyCodeVisible(api.getPanel('agent') !== undefined);
        if (focused !== null)
          requestAnimationFrame(() => {
            if (
              !focused.isConnected ||
              focused.getClientRects().length === 0 ||
              (document.activeElement !== document.body && document.activeElement !== null)
            )
              return;
            focused.focus({ preventScroll: true });
            if (
              input !== null &&
              selection !== null &&
              input.value === selection.value &&
              selection.start !== null &&
              selection.end !== null
            ) {
              try {
                input.setSelectionRange(
                  selection.start,
                  selection.end,
                  selection.direction ?? undefined,
                );
              } catch {
                /* Input types without text selections keep their normal focus. */
              }
            }
          });
      } finally {
        applyingDockLayoutRef.current = false;
      }
    },
    [ensureDockPanels, storage],
  );

  const persistUiPreferences = useCallback(
    (
      next: Partial<{
        workspacePreset: WorkspacePresetId;
        viewMode: EditorViewMode;
        timelineSnapping: boolean;
      }>,
    ) => {
      const current = loadEditorUiPreferences(storage);
      saveEditorUiPreferences(storage, {
        ...current,
        ...next,
      });
    },
    [storage],
  );

  const switchWorkspacePreset = useCallback(
    (next: WorkspacePresetId) => {
      if (next === workspacePresetRef.current) return;
      invalidateMediaImports();
      const api = dockviewApiRef.current;
      const current = workspacePresetRef.current;
      const mode = viewModeRef.current;
      if (api !== null) {
        persistWorkspacePresetLayout(storage, current, mode, api.toJSON());
      }
      workspacePresetRef.current = next;
      setWorkspacePreset(next);
      setEnhanceTool(next === 'enhance' ? 'motion' : 'effects');
      persistUiPreferences({ workspacePreset: next });
      if (api !== null) applyDockLayout(api, mode, next);
    },
    [applyDockLayout, invalidateMediaImports, persistUiPreferences, storage],
  );

  const resetWorkspace = useCallback(() => {
    invalidateMediaImports();
    const target = resetWorkspaceStorage(storage);
    workspacePresetRef.current = target.preset;
    setWorkspacePreset(target.preset);
    setEnhanceTool('effects');
    setViewMode(target.mode);
    viewModeRef.current = target.mode;
    const api = dockviewApiRef.current;
    if (api !== null) applyDockLayout(api, target.mode, target.preset);
  }, [applyDockLayout, invalidateMediaImports, storage]);

  const toggleJoyCode = useCallback(
    (trigger: HTMLElement) => {
      const api = dockviewApiRef.current;
      if (api === null) return;
      const panel = api.getPanel('agent');
      if (panel === undefined) {
        joyCodeLauncherRef.current = trigger;
        activatePanel('agent');
      } else {
        api.removePanel(panel);
        trigger.focus();
      }
    },
    [activatePanel],
  );

  const restorePreviousWorkspace = useCallback(() => {
    if (!restoreWorkspaceResetSnapshot(storage)) return;
    invalidateMediaImports();
    const previous = loadEditorUiPreferences(storage);
    workspacePresetRef.current = previous.workspacePreset;
    viewModeRef.current = previous.viewMode;
    setWorkspacePreset(previous.workspacePreset);
    setViewMode(previous.viewMode);
    const api = dockviewApiRef.current;
    if (api !== null) applyDockLayout(api, previous.viewMode, previous.workspacePreset);
  }, [applyDockLayout, invalidateMediaImports, storage]);

  const switchEditorView = useCallback(() => {
    const api = dockviewApiRef.current;
    if (api === null) return;
    invalidateMediaImports();
    const current = viewModeRef.current;
    persistWorkspacePresetLayout(storage, workspacePresetRef.current, current, api.toJSON());
    const next: EditorViewMode = current === 'vertical' ? 'widescreen' : 'vertical';
    saveViewMode(storage, next);
    persistUiPreferences({ viewMode: next });
    viewModeRef.current = next;
    setViewMode(next);
    applyDockLayout(api, next, workspacePresetRef.current);
  }, [applyDockLayout, invalidateMediaImports, persistUiPreferences, storage]);

  const recordExportEntry = useCallback(
    (entry: ProjectExportProcessEntry) => {
      const next = upsertProjectEntry(exportHistoryRef.current, entry);
      saveProjectExportHistory(storage, projectId, next);
      exportHistoryRef.current = next;
      setExportHistory(next);
    },
    [projectId, storage],
  );
  const nativeExportSaveBusy = useRef(false);
  const deliverNativeExport = useCallback(
    async (entry: ProjectExportProcessEntry, useCachedCopy = false) => {
      if (
        entry.status !== 'completed' ||
        entry.nativeSaveJobId === undefined ||
        nativeExportSaveBusy.current
      )
        return;
      nativeExportSaveBusy.current = true;
      setExportStatus('Choose where to save the verified MP4…');
      let nativeDelivery: 'saved' | 'cancelled' | 'failed';
      let cacheAssetId: string | undefined;
      let cacheUnavailable = entry.nativeCacheUnavailable;
      let pendingCleanup = entry.nativeCacheCleanupId;
      const cleanCache = (id: string) =>
        confirmInternalExportCleanup(() =>
          mediaControlPlaneClient.deleteInternalAsset(
            controlPlaneProject.controlPlaneProjectId,
            id,
          ),
        );
      try {
        if (pendingCleanup !== undefined && (await cleanCache(pendingCleanup)))
          pendingCleanup = undefined;
        if (useCachedCopy) {
          if (pendingCleanup !== undefined) throw new Error(INTERNAL_EXPORT_CLEANUP_WARNING);
          const cached = await exportCachePromise.then((cache) => cache.get(entry.id));
          if (
            !cached ||
            cached.size !== entry.totalBytes ||
            (await sha256OfBlob(cached)) !== entry.sha256
          ) {
            cacheUnavailable = true;
            throw new Error(
              'The cached MP4 is unavailable. Try the native export source or render again.',
            );
          }
          cacheAssetId = 'export-cache-' + crypto.randomUUID();
          setExportStatus('Preparing the verified cached MP4…');
          const asset = await mediaControlPlaneClient.registerAsset(
            controlPlaneProject.controlPlaneProjectId,
            {
              id: cacheAssetId,
              kind: 'video',
              internal: true,
              displayName: 'Verified export cache.mp4.stage',
              sha256: entry.sha256,
              bytes: entry.totalBytes,
              descriptor: { mimeType: 'video/mp4' },
              locations: [{ kind: 'opfs-cache', ref: entry.id }],
            },
          );
          await mediaControlPlaneClient.uploadAssetOriginal(
            controlPlaneProject.controlPlaneProjectId,
            asset,
            cached,
          );
          setExportStatus('Choose where to save the verified MP4…');
        }
        nativeDelivery = await mediaControlPlaneClient.saveNativeExport(
          {
            jobId: entry.nativeSaveJobId,
            ...(cacheAssetId === undefined ? {} : { cacheAssetId }),
          },
          entry.filename,
          entry.sha256,
        );
        setExportStatus(
          nativeDelivery === 'saved'
            ? 'MP4 saved and verified.'
            : 'Save cancelled. The verified MP4 is ready in Recent processes.',
        );
      } catch (error) {
        nativeDelivery = 'failed';
        setExportStatus(
          error instanceof Error ? error.message : 'The verified MP4 could not be saved.',
        );
      } finally {
        if (cacheAssetId !== undefined && !(await cleanCache(cacheAssetId))) {
          pendingCleanup = cacheAssetId;
          showToast(INTERNAL_EXPORT_CLEANUP_WARNING, 'info');
        }
        nativeExportSaveBusy.current = false;
      }
      const current = exportHistoryRef.current.find(({ id }) => id === entry.id);
      if (current?.status !== 'completed') return;
      try {
        const { nativeCacheCleanupId: _priorCleanup, ...metadata } = current;
        recordExportEntry({
          ...metadata,
          ...(pendingCleanup === undefined ? {} : { nativeCacheCleanupId: pendingCleanup }),
          ...(cacheUnavailable ? { nativeCacheUnavailable: true as const } : {}),
          nativeDelivery: current.nativeDelivery === 'saved' ? 'saved' : nativeDelivery,
        });
      } catch {
        // Save outcome does not depend on writing history to local storage.
      }
    },
    [controlPlaneProject.controlPlaneProjectId, recordExportEntry, showToast],
  );
  // Clipboard and snapping commands. The keyboard, the Edit/Clip menus and the timeline
  // toolbar all run these, so each command behaves the same wherever it is started.
  const copySelectedClips = useCallback(() => {
    const current = stateRef.current;
    const composition =
      session.timelineProject.compositions[session.timelineProject.rootCompositionId];
    if (composition === undefined || current.selectedIds.length === 0) return;
    const data = copyTimelineClips(composition, current.selectedIds, session.visualProject);
    if (data && data.items.length > 0) {
      showToast(`Copied ${data.items.length} clip${data.items.length === 1 ? '' : 's'}.`, 'info');
    }
  }, [session, showToast]);

  const cutSelectedClips = useCallback(() => {
    const current = stateRef.current;
    const composition =
      session.timelineProject.compositions[session.timelineProject.rootCompositionId];
    if (composition === undefined || current.selectedIds.length === 0) return;
    const plan = buildTimelineCutPlan({
      composition,
      selectedClipIds: current.selectedIds,
      tracks: timelineTrackFlags,
      visualProject: session.visualProject,
    });
    if (!plan.ok) {
      showToast(plan.reason, 'info');
      return;
    }
    dispatchTimeline(plan.transaction);
    setState((active) => ({
      ...active,
      selectedIds: active.selectedIds.filter((id) => !plan.removedClipIds.includes(id)),
    }));
    showToast(
      `Cut ${plan.removedClipIds.length} clip${plan.removedClipIds.length === 1 ? '' : 's'}.`,
      'info',
    );
  }, [dispatchTimeline, session, showToast, timelineTrackFlags]);

  const pasteClipsAtPlayhead = useCallback(() => {
    const current = stateRef.current;
    const composition =
      session.timelineProject.compositions[session.timelineProject.rootCompositionId];
    if (composition === undefined) return;
    const plan = buildTimelinePastePlan({
      targetProjectId: session.visualProject.id,
      composition,
      playheadUs: current.playheadUs,
      tracks: timelineTrackFlags,
      elementKinds: readTimelineElementKindMap(session.visualProject),
      reservedIds: projectIdsInUse(session.timelineProject, session.visualProject),
    });
    if (!plan.ok) {
      showToast(plan.reason, 'info');
      return;
    }
    // One undo step: the timeline insert, the copied clip state and the media bindings.
    dispatchMediaPlacement(
      timelinePastePlacements(plan.pastes, session.visualProject.assets, {
        width: composition.width,
        height: composition.height,
      }),
      plan.transaction,
      plan.pastes.map((paste) => ({
        sourceClipId: paste.sourceClipId,
        clipId: paste.clipId,
        ...(paste.state === undefined ? {} : { state: paste.state }),
      })),
    );
    setState((active) => ({ ...active, selectedIds: plan.pastedClipIds }));
    showToast(
      `Pasted ${plan.pastedClipIds.length} clip${plan.pastedClipIds.length === 1 ? '' : 's'}.`,
      'info',
    );
  }, [dispatchMediaPlacement, session, showToast, timelineTrackFlags]);

  /** Ctrl/Cmd+D and Clip > Duplicate: every selected clip is copied right after itself, in one undo step. */
  const duplicateSelectedClips = useCallback(
    (composition: Composition, selectedIds: readonly string[]) => {
      const { transaction, lockedSkipped } = buildDuplicateSelectionTransaction({
        composition,
        selectedIds,
        label: (clip) => historyClipName(session.visualProject, clip),
        idSuffix: String(Date.now()),
      });
      if (transaction === undefined) {
        if (lockedSkipped > 0) showToast('Unlock the track before duplicating clips.', 'info');
        return;
      }
      dispatchTimeline(transaction);
      if (lockedSkipped > 0) showToast('Clips on a locked track were not duplicated.', 'info');
    },
    [dispatchTimeline, session.visualProject, showToast],
  );

  const setSnappingPersisted = useCallback(
    (next: boolean) => {
      snappingRef.current = next;
      setSnapping(next);
      persistUiPreferences({ timelineSnapping: next });
    },
    [persistUiPreferences],
  );

  const toggleSnapping = useCallback(() => {
    const next = !snappingRef.current;
    setSnappingPersisted(next);
    showToast(`Snapping ${next ? 'enabled' : 'disabled'}.`, 'info');
  }, [setSnappingPersisted, showToast]);

  useEffect(() => {
    // Space (ADR-0046 section 3): a tap under 250 ms with no pointer down plays
    // or pauses on key-up; a hold lends the Monitor the Hand and does not play;
    // in a text field Space types a space.
    const permitsTransportSpace = (target: EventTarget | null) =>
      canUseEditorSpaceTarget(
        target,
        editorPointerSpaceButton(pointerClickedFocusTarget(document) ?? null),
      );
    const space = createSpaceKeyHandlers(
      monitorSpaceGesture,
      toggleTransportPlayback,
      permitsTransportSpace,
    );
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || keyboardShortcutsOpen) return;
      // A part of the editor that has the pointer or focus (the Monitor) wins;
      // otherwise the global key applies (ADR-0046 B5).
      if (scopedKeyTable.dispatch(event)) {
        event.preventDefault();
        return;
      }
      const action = resolveCustomShortcut(event, shortcutOverrides);
      if (action === undefined) return;
      if (action === 'playback.toggle' && event.isComposing) return;
      // Escape must close the palette even while its search input has focus.
      if (
        action !== 'palette.close' &&
        (isActiveOrEventTargetEditable(event.target) ||
          (action === 'playback.toggle'
            ? !permitsTransportSpace(event.target)
            : isInteractiveTarget(event.target) && interactiveTargetOwnsAction(action)))
      )
        return;
      // Text selected on the page (a chat reply) is copied by the browser, not the selected clip.
      if (actionYieldsToSelectedText(action) && pageTextIsSelected()) return;
      // Space with Shift, Ctrl, Alt or Meta does nothing (no play, no hold).
      if (action === 'playback.toggle' && event.key === ' ' && hasKeyModifier(event)) return;
      if (action === 'playback.toggle' && event.repeat) {
        event.preventDefault();
        return;
      }
      const current = stateRef.current;
      const composition =
        session.timelineProject.compositions[session.timelineProject.rootCompositionId];
      const durationUs = composition === undefined ? 0 : timelineEffectiveDurationUs(composition);
      const selection = composition?.tracks
        .flatMap((track) => track.clips.map((clip) => ({ track, clip })))
        .find((item) => current.selectedIds.includes(item.clip.id));
      switch (action) {
        case 'playback.toggle':
          // Key-down only starts the Space gesture; key-up decides tap or hold.
          if (event.key === ' ') space.keyDown(event);
          else toggleTransportPlayback();
          break;
        case 'history.undo':
          undo();
          break;
        case 'history.redo':
          redo();
          break;
        case 'palette.toggle':
          togglePopup(POPUP_IDS.commandPalette);
          break;
        case 'palette.close':
          closePopup(POPUP_IDS.commandPalette);
          closePopup(POPUP_IDS.recentProcesses);
          break;
        case 'playhead.back':
          seek(Math.max(0, current.playheadUs - 1_000_000));
          break;
        case 'playhead.forward':
          seek(Math.min(durationUs, current.playheadUs + 1_000_000));
          break;
        case 'playhead.backFine':
          seek(Math.max(0, current.playheadUs - 100_000));
          break;
        case 'playhead.forwardFine':
          seek(Math.min(durationUs, current.playheadUs + 100_000));
          break;
        case 'playhead.start':
          seek(0);
          break;
        case 'playhead.end':
          seek(durationUs);
          break;
        case 'shortcuts.toggle':
          setKeyboardShortcutsOpen((open) => !open);
          break;
        case 'playhead.frameBack':
          monitorTransportRef.current.stepFrame(-1);
          break;
        case 'playhead.frameForward':
          monitorTransportRef.current.stepFrame(1);
          break;
        case 'jkl.reverse':
          monitorTransportRef.current.pressJkl('j');
          break;
        case 'jkl.stop':
          monitorTransportRef.current.pressJkl('k');
          break;
        case 'jkl.forward':
          monitorTransportRef.current.pressJkl('l');
          break;
        case 'playback.loop':
          monitorTransportRef.current.toggleLoop();
          break;
        case 'range.in':
          monitorTransportRef.current.setInPoint();
          break;
        case 'range.out':
          monitorTransportRef.current.setOutPoint();
          break;
        case 'range.clear':
          monitorTransportRef.current.clearMarks();
          break;
        case 'range.playInOut':
          monitorTransportRef.current.playInToOut();
          break;
        case 'monitor.fullscreen':
          window.dispatchEvent(new Event(MONITOR_FULLSCREEN_EVENT));
          break;
        case 'clip.split': {
          if (composition === undefined || selection === undefined) return;
          if (selection.track.locked === true) {
            showToast('Unlock the track before splitting clips.', 'info');
            return;
          }
          const endUs = selection.clip.startUs + selection.clip.durationUs;
          if (current.playheadUs <= selection.clip.startUs || current.playheadUs >= endUs) return;
          dispatchTimeline({
            label: `Split ${historyClipName(session.visualProject, selection.clip)}`,
            commands: [
              {
                type: 'timeline.splitClip',
                payload: {
                  compositionId: composition.id,
                  trackId: selection.track.id,
                  clipId: selection.clip.id,
                  atUs: current.playheadUs,
                  newClipId: `${selection.clip.id}-split-${current.playheadUs}`,
                },
              },
            ],
          });
          break;
        }
        case 'clip.delete': {
          if (composition === undefined || current.selectedIds.length === 0) return;
          const plan = buildTimelineDeletePlan({
            composition,
            selectedIds: current.selectedIds,
            tracks: timelineTrackFlags,
          });
          if (!plan.ok) {
            showToast(plan.reason, 'info');
            return;
          }
          dispatchTimeline(plan.transaction);
          setState((active) => ({
            ...active,
            selectedIds: active.selectedIds.filter((id) => !plan.clipIds.includes(id)),
          }));
          break;
        }
        case 'clip.duplicate': {
          if (composition === undefined || selection === undefined) return;
          duplicateSelectedClips(composition, current.selectedIds);
          break;
        }
        case 'clip.copy':
          if (isEditableTarget(document.activeElement)) {
            document.execCommand?.('copy');
            return 'preserve-focus';
          }
          copySelectedClips();
          break;
        case 'clip.cut':
          if (isEditableTarget(document.activeElement)) {
            document.execCommand?.('cut');
            return 'preserve-focus';
          }
          cutSelectedClips();
          break;
        case 'clip.paste': {
          const activeEl = document.activeElement;
          if (isEditableTarget(activeEl)) {
            if (activeEl instanceof HTMLTextAreaElement || activeEl instanceof HTMLInputElement) {
              void navigator.clipboard
                ?.readText?.()
                .then((clipText) => {
                  const start = activeEl.selectionStart ?? activeEl.value.length;
                  const end = activeEl.selectionEnd ?? start;
                  const nextVal =
                    activeEl.value.slice(0, start) + clipText + activeEl.value.slice(end);
                  const proto =
                    activeEl instanceof HTMLTextAreaElement
                      ? window.HTMLTextAreaElement.prototype
                      : window.HTMLInputElement.prototype;
                  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(activeEl, nextVal);
                  activeEl.dispatchEvent(new Event('input', { bubbles: true }));
                  const cursor = start + clipText.length;
                  activeEl.setSelectionRange?.(cursor, cursor);
                })
                .catch(() => {
                  document.execCommand?.('paste');
                });
            } else {
              document.execCommand?.('paste');
            }
            return 'preserve-focus';
          }
          pasteClipsAtPlayhead();
          break;
        }
        case 'snapping.toggle':
          toggleSnapping();
          break;
      }
      event.preventDefault();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      space.keyUp(event);
    };
    // Any pointer going down while Space is held makes it a hold, not a tap.
    const onPointerDown = () => monitorSpaceGesture.pointerDown();
    const onBlur = () => {
      monitorSpaceGesture.cancel();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [
    keyboardShortcutsOpen,
    shortcutOverrides,
    closePopup,
    copySelectedClips,
    duplicateSelectedClips,
    cutSelectedClips,
    dispatchTimeline,
    pasteClipsAtPlayhead,
    redo,
    seek,
    session,
    showToast,
    timelineTrackFlags,
    togglePlayback,
    toggleTransportPlayback,
    togglePopup,
    toggleSnapping,
    undo,
  ]);

  const runSelectedClipAction = useCallback(
    (kind: 'split' | 'duplicate' | 'delete') => {
      const current = stateRef.current;
      const composition =
        session.timelineProject.compositions[session.timelineProject.rootCompositionId];
      if (composition === undefined) return;
      const selection = composition.tracks
        .flatMap((track) => track.clips.map((clip) => ({ track, clip })))
        .find((item) => current.selectedIds.includes(item.clip.id));
      if (selection === undefined) return;
      if (selection.track.locked === true) {
        showToast('Unlock the track before editing this clip.', 'info');
        return;
      }
      if (kind === 'split') {
        const endUs = selection.clip.startUs + selection.clip.durationUs;
        if (current.playheadUs <= selection.clip.startUs || current.playheadUs >= endUs) return;
        dispatchTimeline({
          label: `Split ${historyClipName(session.visualProject, selection.clip)}`,
          commands: [
            {
              type: 'timeline.splitClip',
              payload: {
                compositionId: composition.id,
                trackId: selection.track.id,
                clipId: selection.clip.id,
                atUs: current.playheadUs,
                newClipId: `${selection.clip.id}-split-${current.playheadUs}`,
              },
            },
          ],
        });
        return;
      }
      if (kind === 'duplicate') {
        duplicateSelectedClips(composition, current.selectedIds);
        return;
      }
      const plan = buildTimelineDeletePlan({
        composition,
        selectedIds: current.selectedIds,
        tracks: timelineTrackFlags,
      });
      if (!plan.ok) {
        showToast(plan.reason, 'info');
        return;
      }
      dispatchTimeline(plan.transaction);
      setState((active) => ({
        ...active,
        selectedIds: active.selectedIds.filter((id) => !plan.clipIds.includes(id)),
      }));
    },
    [dispatchTimeline, duplicateSelectedClips, session, showToast, timelineTrackFlags],
  );

  const flushSaveForExport = useCallback(
    async (signal: AbortSignal) => {
      const owner = currentExportOwner();
      const save = exportSaveRef.current;
      const revision = await awaitExportSave(async () => save?.flushSave(), signal);
      if (save === undefined) return undefined;
      if (revision === undefined)
        throw new Error(
          'The project save could not be confirmed. Save or reopen it and start a new export.',
        );
      const current = currentExportOwner();
      if (!markedExportOwnerMatches({ ...owner, savedRevision: revision }, current))
        throw new Error('The project changed while preparing export. Start a new export.');
      return revision;
    },
    [currentExportOwner],
  );

  const handleStillExport = useCallback(
    async (suggestedFilename?: string) => {
      if (exportInFlightRef.current || selectionBatchRef.current !== undefined) return;
      exportInFlightRef.current = true;
      setExporting(true);
      const controller = new AbortController();
      exportAbortRef.current = controller;
      let resolver: ReturnType<typeof mediaResolver.forkForProject> | undefined;
      try {
        const timeUs = stateRef.current.playheadUs;
        window.clearTimeout(exportToastTimerRef.current);
        setExportStatus('Preparing PNG still…');
        const revision = await flushSaveForExport(controller.signal);
        controller.signal.throwIfAborted();
        const visualProject = structuredClone(session.visualProject);
        const timelineProject = structuredClone(session.timelineProject);
        const projectRevision = session.projectRevisionId;
        const historyRevision = session.historyCursorSequence;
        const activeResolver = mediaResolver.forkForProject(visualProject, undefined, revision);
        resolver = activeResolver;
        const matchesSavedDraft = nativeSave?.matchesSavedDraft;
        const assertCurrent = (signal: AbortSignal) =>
          assertSavedProjectExportCurrent({
            projectId,
            revision,
            signal,
            isSessionCurrent: () =>
              visualProject.id === projectId &&
              timelineProject.id === projectId &&
              session.visualProject.id === projectId &&
              session.timelineProject.id === projectId &&
              session.projectRevisionId === projectRevision &&
              session.historyCursorSequence === historyRevision,
            matchesSavedDraft:
              matchesSavedDraft === undefined
                ? undefined
                : (savedRevision) =>
                    matchesSavedDraft(savedRevision, () =>
                      readCompleteEditorSessionBundle(session),
                    ),
            assertOriginalsCurrent: (currentSignal) =>
              activeResolver.assertExportOriginalsCurrent(currentSignal),
          });
        await exportSavedStillPng({
          visualProject,
          timelineProject,
          timeUs,
          signal: controller.signal,
          assertCurrent,
          cspSafe: true,
          filename:
            suggestedFilename !== undefined && suggestedFilename.trim().length > 0
              ? suggestedFilename.trim()
              : `${exportProjectFilenameStem(visualProject.title) ?? `joy-still-${crypto.randomUUID()}`}.png`,
          download: triggerBrowserDownload,
          loadProjectAssetBlob: async (assetId) => {
            const source = await activeResolver.resolveForExport(assetId);
            if (
              source.provenance !== 'project-folder-original' ||
              source.savedRevision !== revision
            )
              throw new Error('Still export requires a verified saved original.');
            const response = await fetch(source.url, { signal: controller.signal });
            if (!response.ok) throw new Error('A saved original is unavailable.');
            return response.blob();
          },
        });
        setExportStatus('PNG download started.');
      } catch (error) {
        setExportStatus(
          controller.signal.aborted
            ? 'PNG export canceled.'
            : `Still export failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        resolver?.clear();
        if (exportAbortRef.current === controller) exportAbortRef.current = null;
        exportInFlightRef.current = false;
        setExporting(false);
        window.clearTimeout(exportToastTimerRef.current);
        exportToastTimerRef.current = window.setTimeout(() => setExportStatus(undefined), 8_000);
      }
    },
    [flushSaveForExport, mediaResolver, nativeSave, projectId, session],
  );

  const handleExport = useCallback(
    async (
      retryEntry?: ProjectExportProcessEntry,
      options?: {
        readonly allowMissing?: boolean;
        readonly sourceRange?: StudioMarkedRange;
        readonly owner?: MarkedExportOwner;
        readonly batch?: SelectionExportBatch;
        readonly suggestedFilename?: string;
        readonly presetOverride?: ExportPresetId;
        readonly videoCodecOverride?: 'h264' | 'hevc' | 'vp9';
        readonly normalizeOverride?: boolean;
        readonly markedRangeOverride?: boolean;
      },
    ) => {
      if (exportInFlightRef.current) return;
      if (selectionBatchRef.current !== undefined && selectionBatchRef.current !== options?.batch)
        return;
      if (
        options?.batch !== undefined &&
        (options.batch.signal.aborted ||
          !markedExportOwnerMatches(options.batch.owner, currentExportOwner()))
      )
        return;
      if (
        options?.allowMissing &&
        (options.owner === undefined ||
          !markedExportOwnerMatches(options.owner, currentExportOwner()))
      ) {
        setExportStatus('The project changed; start the export again.');
        return;
      }
      const retryPreset = retryEntry?.presetId;
      if (
        retryEntry?.manifest.sourceRange !== undefined &&
        retryEntry.manifest.sourceRangeInput === undefined
      ) {
        setExportStatus('This older range export cannot be safely retried. Start a new export.');
        return;
      }
      if (retryPreset !== undefined && !isExportPresetId(retryPreset)) {
        setExportStatus('Export retry failed: the saved preset is no longer supported.');
        return;
      }
      const activeExportPreset =
        retryPreset ?? options?.batch?.preset ?? options?.presetOverride ?? exportPreset;
      const audioNormalization = exportAudioNormalization(
        options?.batch?.normalize ?? options?.normalizeOverride ?? normalizeExportLoudness,
        retryEntry?.manifest,
      );
      const videoCodec = exportVideoCodec(
        options?.batch?.codec ?? options?.videoCodecOverride ?? exportVideoFormat,
        retryEntry?.manifest,
      );
      const marks = monitorTransportRef.current.marks;
      const abortController = new AbortController();
      let savedExportRevision = currentExportOwner().savedRevision;
      if (options?.batch === undefined && !options?.allowMissing) {
        exportInFlightRef.current = true;
        exportAbortRef.current = abortController;
        setExporting(true);
        window.clearTimeout(exportToastTimerRef.current);
        setExportStatus('Confirming the project save…');
        try {
          savedExportRevision = await flushSaveForExport(abortController.signal);
          abortController.signal.throwIfAborted();
        } catch (error) {
          setExportStatus(
            abortController.signal.aborted
              ? 'Export canceled.'
              : `Export failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          return;
        } finally {
          if (exportAbortRef.current === abortController) exportAbortRef.current = null;
          exportInFlightRef.current = false;
          setExporting(false);
        }
      }
      const exportTimelineProject = structuredClone(session.timelineProject);
      // A let: the missing-clip check below may replace the transitions on this private copy.
      let exportVisualProject = structuredClone(session.visualProject);
      const exportAudioState = structuredClone(audioState);
      const busEffects = exportBusEffects(exportAudioState.buses, exportAudioState.effects);
      const exportArtifacts = structuredClone(session.artifacts);
      const exportWorkflowGraph = structuredClone(session.workflowGraph);
      const compositionV1 = exportVisualProject.compositions[exportVisualProject.rootCompositionId];
      const exportSettings = resolveExportSettings(activeExportPreset, {
        width: compositionV1?.width ?? 1080,
        height: compositionV1?.height ?? 1920,
      });
      let frameRateRational: { readonly num: number; readonly den: number } | undefined;
      try {
        frameRateRational = exportRequestedFrameRate(
          options?.batch?.rateChoice ?? exportFrameRateChoice,
          exportTimelineProject.compositions[exportTimelineProject.rootCompositionId]?.frameRate,
          retryEntry?.manifest,
        );
      } catch (error) {
        setExportStatus(`Export failed: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      const { width, height, videoBitrate, audio } = exportSettings;
      const frameRate =
        frameRateRational === undefined
          ? exportSettings.frameRate
          : frameRateRational.num / frameRateRational.den;
      let sourceRangeInput: StudioMarkedRange | undefined;
      let sourceRange: StudioMarkedRange | undefined;
      if (retryEntry !== undefined)
        sourceRangeInput = retryEntry.manifest.sourceRangeInput ?? retryEntry.manifest.sourceRange;
      else if (options?.batch !== undefined) sourceRangeInput = options.sourceRange;
      else if (options?.allowMissing) sourceRangeInput = options.sourceRange;
      else if (options?.markedRangeOverride ?? exportMarkedRange) {
        const owner = monitorMarksOwnerRef.current;
        if (
          owner.projectId !== projectId ||
          owner.session !== session ||
          owner.rootId !== exportTimelineProject.rootCompositionId
        ) {
          setExportStatus('Set Monitor In and Out marks for this project before exporting.');
          return;
        }
        if (marks.inUs === undefined || marks.outUs === undefined) {
          setExportStatus('Set both Monitor In and Out marks before exporting the range.');
          return;
        }
        sourceRangeInput = { startUs: marks.inUs, endUs: marks.outUs };
      }
      if (options?.batch !== undefined && sourceRangeInput === undefined) return;
      const dimensionValidation = validateH264ExportDimensions(width, height);
      if (!dimensionValidation.ok) {
        window.clearTimeout(exportToastTimerRef.current);
        showToast(dimensionValidation.reason, 'error');
        setExportStatus(`Export failed: ${dimensionValidation.reason}`);
        setExportProgress(undefined);
        return;
      }
      const missingLuts = missingColorLutExportDependencies(exportVisualProject);
      if (missingLuts.length > 0) {
        showToast(
          `Some custom LUTs are unavailable (${missingLuts.join(', ')}). Export will continue with the remaining color-grade controls.`,
        );
      }
      // Retain the private resolver's cache snapshot; export resolution still requires a
      // verified original from the saved project folder.
      const retainedExportBlobs = new Map<string, Blob>();
      const exportMattes = readImageMatteMap(exportVisualProject);
      for (const assetId of [
        ...Object.values(exportVisualProject.visualObjects).flatMap((object) =>
          object.assetId === undefined ? [] : [object.assetId],
        ),
        ...Object.values(exportMattes),
      ]) {
        const blob = stickerImageCache.rememberedBlob(assetId);
        if (blob !== undefined) retainedExportBlobs.set(assetId, blob);
      }
      const exportMediaResolver = mediaResolver.forkForProject(
        exportVisualProject,
        {
          get: async (assetId) => {
            try {
              return (
                (await (await originalAssetCachePromise).get(assetId)) ??
                retainedExportBlobs.get(assetId)
              );
            } catch {
              return retainedExportBlobs.get(assetId);
            }
          },
        },
        savedExportRevision,
      );
      const loadExportAssetBlob = async (
        assetId: string,
        signal?: AbortSignal,
      ): Promise<Blob | undefined> => {
        return exportMediaResolver.loadExportOriginalBlob(assetId, signal);
      };
      const exportColorLutResolver = createProjectColorLutResolver({
        project: exportVisualProject,
        loadProjectAssetBlob: loadExportAssetBlob,
        onWarning: (message) => showToast(message),
      });
      const sourceProjectRevisionId = session.projectRevisionId;
      const sourceRevision = session.historyCursorSequence;
      const promptOwner: MarkedExportOwner = {
        projectId,
        session,
        rootId: exportTimelineProject.rootCompositionId,
        projectRevision: sourceProjectRevisionId,
        historyRevision: sourceRevision,
        savedRevision: savedExportRevision,
      };
      const isOwnerCurrent = () => markedExportOwnerMatches(promptOwner, currentExportOwner());
      const matchesSavedDraft = nativeSave?.matchesSavedDraft;
      const assertExportCurrent = (signal: AbortSignal) =>
        assertSavedProjectExportCurrent({
          projectId,
          revision: savedExportRevision,
          signal,
          isSessionCurrent: () =>
            isOwnerCurrent() &&
            exportVisualProject.id === projectId &&
            exportTimelineProject.id === projectId &&
            session.visualProject.id === projectId &&
            session.timelineProject.id === projectId &&
            session.projectRevisionId === sourceProjectRevisionId &&
            session.historyCursorSequence === sourceRevision,
          matchesSavedDraft:
            matchesSavedDraft === undefined
              ? undefined
              : (savedRevision) =>
                  matchesSavedDraft(savedRevision, () => readCompleteEditorSessionBundle(session)),
          assertOriginalsCurrent: (currentSignal) =>
            exportMediaResolver.assertExportOriginalsCurrent(currentSignal),
        });
      let selectedMimeType: ReturnType<typeof selectBrowserMp4MimeType>;
      try {
        selectedMimeType = selectBrowserMp4MimeType();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        window.clearTimeout(exportToastTimerRef.current);
        setExportStatus(`Export failed: ${message}`);
        setExportProgress(undefined);
        return;
      }
      // T-R04: claim the export before the first await, so a second click cannot start another
      // one. A clip whose file is missing is listed first: the owner relinks, exports with those
      // clips drawn black and silent, or cancels.
      exportInFlightRef.current = true;
      const abortBatchItem = () => abortController.abort();
      options?.batch?.signal.addEventListener('abort', abortBatchItem, { once: true });
      if (options?.batch?.signal.aborted) abortController.abort();
      exportAbortRef.current = abortController;
      setExporting(true);
      setExportStatus('Preparing export…');
      let missingClips: readonly MissingExportClip[];
      let markedPlan: ReturnType<typeof planStudioMarkedExport> | undefined;
      let markedDependencies: Awaited<ReturnType<typeof markedExportDependencies>> | undefined;
      try {
        // Some downstream consumers still use bare clip IDs.
        // Reject collisions on the same saved snapshot before any of those decisions.
        assertLegacyExportOccurrencesUnambiguous(
          indexExportOccurrences(
            flattenRootTimelineVideoClips(exportTimelineProject, undefined, exportVisualProject),
            savedExportRevision,
          ),
        );
        if (sourceRangeInput !== undefined) {
          const all = flattenRootTimelineVideoClips(
            exportTimelineProject,
            undefined,
            exportVisualProject,
          );
          const kinds = readTimelineElementKindMap(exportVisualProject);
          const end = all
            .filter((clip) =>
              isExportDurationTimelineClip(
                timelineElementKindForClip(clip, kinds),
                exportVisualProject.assets[clip.assetId]?.kind,
              ),
            )
            .reduce((value, clip) => Math.max(value, clip.startUs + clip.durationUs), 0);
          const fullDurationUs =
            end ||
            exportTimelineProject.compositions[exportTimelineProject.rootCompositionId]
              ?.durationUs ||
            30_000_000;
          markedPlan = planStudioMarkedExport(
            fullDurationUs,
            frameRateRational ?? { num: frameRate, den: 1 },
            sourceRangeInput,
            frameRateRational === undefined,
          );
          sourceRange = markedPlan.sourceRange;
          if (
            retryEntry?.manifest.sourceRangeInput !== undefined &&
            (retryEntry.manifest.sourceRange?.startUs !== sourceRange.startUs ||
              retryEntry.manifest.sourceRange.endUs !== sourceRange.endUs)
          )
            throw new Error('The saved export range no longer matches the project frame grid.');
          if (markedPlan.frameCount > 100_000)
            throw new Error('The marked export exceeds the frame verification limit.');
          markedDependencies = await markedExportDependencies({
            project: exportVisualProject,
            timeline: exportTimelineProject,
            clips: all,
            hidden: hiddenClipIds(exportTimelineProject, exportVisualProject),
            ...(savedExportRevision === undefined ? {} : { revision: savedExportRevision }),
            plan: markedPlan,
            audioStartUs: exportAudioMixStartUs(
              markedPlan.sourceRange.startUs,
              exportAudioState.buses,
              busEffects,
            ),
            legacyPreset: frameRateRational === undefined,
            signal: abortController.signal,
            isCurrent: isOwnerCurrent,
          });
        }
        await assertExportCurrent(abortController.signal);
        missingClips = missingExportClips(
          exportTimelineProject,
          await createMissingMediaHost(
            session,
            () => originalAssetCachePromise,
            sampleMediaCopies.get(session),
            {
              snapshot: {
                visualProject: exportVisualProject,
                timelineProject: exportTimelineProject,
                artifacts: exportArtifacts,
                workflowGraph: exportWorkflowGraph,
              },
              catalogSnapshot: () => exportMediaResolver.catalogClaims(),
            },
          ).list(exportAudioState.clips),
          exportAudioState.clips,
          exportVisualProject,
          { ownerRevision: savedExportRevision },
        );
        abortController.signal.throwIfAborted();
        if (!isOwnerCurrent()) throw new Error('The project changed during export preparation.');
        if (markedDependencies !== undefined)
          missingClips = missingClips.flatMap((clip) => {
            const missingVisualSource =
              clip.missingVisualSource && markedDependencies!.keys.has(clip.occurrenceKey);
            const missingAudioSource =
              clip.missingAudioSource && markedDependencies!.audioKeys.has(clip.occurrenceKey);
            return missingVisualSource || missingAudioSource
              ? [{ ...clip, missingVisualSource, missingAudioSource }]
              : [];
          });
      } catch (error) {
        options?.batch?.signal.removeEventListener('abort', abortBatchItem);
        exportInFlightRef.current = false;
        if (exportAbortRef.current === abortController) exportAbortRef.current = null;
        setExporting(false);
        exportMediaResolver.clear();
        const message = error instanceof Error ? error.message : String(error);
        window.clearTimeout(exportToastTimerRef.current);
        setExportStatus(`Export failed: ${message}`);
        setExportProgress(undefined);
        return;
      }
      if (missingClips.length > 0 && options?.allowMissing !== true) {
        options?.batch?.signal.removeEventListener('abort', abortBatchItem);
        exportInFlightRef.current = false;
        if (exportAbortRef.current === abortController) exportAbortRef.current = null;
        setExporting(false);
        setExportStatus(undefined);
        exportMediaResolver.clear();
        setMissingExportPrompt({
          clips: missingClips,
          fps: monitorFps(
            exportTimelineProject.compositions[exportTimelineProject.rootCompositionId]?.frameRate,
          ),
          retryEntry,
          sourceRange: sourceRangeInput,
          owner: promptOwner,
          ...(options?.batch === undefined ? {} : { batch: options.batch }),
          ...(options?.suggestedFilename === undefined
            ? {}
            : { suggestedFilename: options.suggestedFilename }),
        });
        return 'prompt' as const;
      }
      const missingVisualIds = missingExportVisualClipIds(missingClips);
      const missingVisualOccurrences = missingExportOccurrenceKeys(missingClips, 'visual');
      const missingAudioOccurrences = missingExportOccurrenceKeys(missingClips, 'audio');
      // T-R04: a transition with a missing side is dropped, so the present clip plays as a cut.
      if (missingVisualIds.size > 0 && exportVisualProject.transitions !== undefined) {
        exportVisualProject = {
          ...exportVisualProject,
          transitions: transitionsWithoutMissingClips(
            exportVisualProject.transitions,
            missingVisualIds,
          ),
        };
      }
      window.clearTimeout(exportToastTimerRef.current);
      setExportStatus('Building render manifest…');
      setExportProgress(0.02);
      const entryId =
        retryEntry?.id ??
        (options?.batch === undefined
          ? `export-${Date.now()}`
          : `${options.batch.id}-${options.batch.index + 1}`);
      const attemptNonce =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID().replaceAll('-', '').slice(0, 20)
          : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
      // Keep the logical history entry stable for retry, but never reuse the
      // server asset/job identity from a crashed attempt.
      const attemptKey = `${entryId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64)}-${attemptNonce}`;
      const startedAt = retryEntry?.startedAt ?? new Date().toISOString();
      const exportFilename =
        retryEntry?.filename ??
        (options?.batch === undefined
          ? options?.suggestedFilename && options.suggestedFilename.trim().length > 0
            ? options.suggestedFilename.trim()
            : (exportProjectFilenameStem(exportVisualProject.title)?.concat('.mp4') ??
              `joy-media-export-${Date.now()}.mp4`)
          : options.batch.filenameStem !== undefined && options.batch.filenameStem.trim().length > 0
            ? `${options.batch.filenameStem.trim()}-${String(options.batch.index + 1).padStart(2, '0')}.mp4`
            : `joy-${options.batch.id}-${String(options.batch.index + 1).padStart(2, '0')}-${sourceRangeInput!.startUs}-${sourceRangeInput!.endUs}us.mp4`);
      let retryManifest: ExportRetryManifest | undefined;
      let exportFingerprint: string | undefined;
      let retryInputsAccepted = retryEntry === undefined;
      const startTimers: number[] = [];
      let activeAudioContext: AudioContext | undefined;
      let activeMixedAudioSource: AudioBufferSourceNode | undefined;
      let mixedAudioStarted = false;
      let activeRenderer: BrowserPixiRenderer | undefined;
      let activeRecorderCanvas: HTMLCanvasElement | undefined;
      let exportSceneCache: HtmlSceneSurfaceCache | undefined;
      let exportScene3dRenderer: Scene3dFrameSurfaceRendererType | undefined;
      let withSceneOccurrenceNodesFn: typeof WithSceneOccurrenceNodesFn | undefined;
      let exportImageCache: StickerImageCache | undefined;
      let stagedExportAssetId: string | undefined = retryEntry?.stagedAssetId;
      let internalCleanupUnconfirmed = retryEntry?.internalCleanupUnconfirmed === true;
      let cleanupWarningRaised = false;
      let confirmedCleanupId: string | undefined;
      let lastCleanupAttemptId: string | undefined;
      const cleanupStagedAsset = async (assetId: string) => {
        lastCleanupAttemptId = assetId;
        const confirmed = await confirmInternalExportCleanup(() =>
          mediaControlPlaneClient.deleteInternalAsset(
            controlPlaneProject.controlPlaneProjectId,
            assetId,
          ),
        );
        if (confirmed) confirmedCleanupId = assetId;
        else {
          internalCleanupUnconfirmed = true;
          cleanupWarningRaised = true;
        }
        return confirmed;
      };
      const exportMediaCleanup: Array<{
        readonly video?: HTMLVideoElement;
        readonly animated?: AnimatedImageFrameSource;
        readonly frameSource?: ExportFrameSource;
      }> = [];
      let activeExportAudioTrack: MediaStreamTrack | undefined;
      let operationStarted = false;
      let exportCompleted = false;
      let pendingExportUrl: string | undefined;
      const preloadStage = <T,>(
        stage: ExportPreloadStage,
        operation: (signal: AbortSignal) => Promise<T>,
        timeoutMs?: number,
      ) => {
        setExportStatus(`${stage[0]!.toUpperCase()}${stage.slice(1)}…`);
        return runExportPreloadStage(stage, operation, abortController.signal, timeoutMs);
      };
      try {
        await assertExportCurrent(abortController.signal);
        if (
          (videoCodec === 'hevc' || videoCodec === 'vp9') &&
          !(await canVerifyDeliveryCodec(videoCodec, width, height))
        )
          throw new Error(
            `${videoCodec.toUpperCase()} export verification is unavailable on this device.`,
          );
        if (retryEntry?.stagedAssetId !== undefined) {
          // The host may lack the original catalog witness after a restart.
          if (await cleanupStagedAsset(retryEntry.stagedAssetId)) stagedExportAssetId = undefined;
        }
        const estimate = await navigator.storage?.estimate?.();
        if (
          estimate?.quota !== undefined &&
          estimate.usage !== undefined &&
          estimate.quota > 0 &&
          estimate.usage / estimate.quota > 0.95
        ) {
          throw new Error('Browser storage is almost full. Free space before exporting.');
        }
        const preparedImages = await prepareExportStickerImageCache(
          (cache, preparationSignal) =>
            syncStickerBitmaps(
              exportVisualProject,
              cache,
              loadExportAssetBlob,
              preparationSignal,
              markedDependencies?.imageIds,
            ),
          abortController.signal,
        );
        const ownedImageCache = preparedImages.cache;
        exportImageCache = ownedImageCache;
        abortController.signal.throwIfAborted();
        const drawableImageIds = preparedImages.drawableIds;
        const exportImageBitmaps = ownedImageCache.bitmaps(0);
        const exportImageSizes = Object.fromEntries(
          [...exportImageBitmaps].map(([id, bitmap]) => [
            id,
            { width: bitmap.width, height: bitmap.height },
          ]),
        );
        const compositionTimeline =
          exportTimelineProject.compositions[exportTimelineProject.rootCompositionId];
        const allTimelineClips = flattenRootTimelineVideoClips(
          exportTimelineProject,
          undefined,
          exportVisualProject,
        ).filter(
          (clip) =>
            markedDependencies === undefined ||
            markedDependencies.keys.has(
              exportOccurrenceKey(clip.compositionPath, savedExportRevision),
            ) ||
            markedDependencies.audioKeys.has(
              exportOccurrenceKey(clip.compositionPath, savedExportRevision),
            ),
        );
        if (
          allTimelineClips.some(
            (clip) =>
              clip.timeRemap !== undefined &&
              (missingVisualOccurrences.has(
                exportOccurrenceKey(clip.compositionPath, savedExportRevision),
              ) ||
                missingAudioOccurrences.has(
                  exportOccurrenceKey(clip.compositionPath, savedExportRevision),
                )),
          )
        )
          throw new Error('Time-remapped audio requires its original media to be available.');
        // Missing visuals keep their place in the duration (they render black) but have no source.
        const sourcedTimelineClips = filterMissingExportOccurrences(
          allTimelineClips,
          missingVisualOccurrences,
          savedExportRevision,
        );
        const exportElementKinds = readTimelineElementKindMap(exportVisualProject);
        const playableTimelineClips = sourcedTimelineClips.filter((clip) => {
          if (
            markedDependencies !== undefined &&
            !markedDependencies.keys.has(
              exportOccurrenceKey(clip.compositionPath, savedExportRevision),
            )
          )
            return false;
          const kind = timelineElementKindForClip(clip, exportElementKinds);
          const assetRecord = exportVisualProject.assets[clip.assetId];
          return isExportVisualTimelineClip(kind, assetRecord?.kind, assetRecord);
        });
        const durationTimelineClips = allTimelineClips.filter((clip) => {
          const kind = timelineElementKindForClip(clip, exportElementKinds);
          const assetRecord = exportVisualProject.assets[clip.assetId];
          return isExportDurationTimelineClip(kind, assetRecord?.kind, assetRecord);
        });
        const contentEndUs = durationTimelineClips.reduce(
          (end, clip) => Math.max(end, clip.startUs + clip.durationUs),
          0,
        );
        const durationUs =
          markedPlan?.durationUs ??
          (contentEndUs > 0 ? contentEndUs : (compositionTimeline?.durationUs ?? 30_000_000));
        const totalFrames =
          markedPlan?.frameCount ??
          (frameRateRational === undefined
            ? Math.max(1, Math.round((durationUs / 1_000_000) * frameRate))
            : exportFrameCount(durationUs, frameRateRational));
        const manifest: BrowserExportManifest &
          Pick<ExportRetryManifest, 'audioNormalization' | 'videoCodec'> = Object.freeze({
          width,
          height,
          frameRate,
          ...(frameRateRational === undefined ? {} : { frameRateRational }),
          ...(sourceRange === undefined ? {} : { sourceRange }),
          ...(sourceRangeInput === undefined ? {} : { sourceRangeInput }),
          durationUs,
          videoBitrate,
          audio,
          ...(audioNormalization === undefined ? {} : { audioNormalization }),
          ...(videoCodec === undefined ? {} : { videoCodec }),
        });
        // Extend the frozen Worker manifest once with the already-derived
        // authored cadence. This immutable value is the only expectation
        // source for the final encoded Blob; it is never learned from output.
        const finalEncodedVerificationManifest = Object.freeze({
          ...manifest,
          frameCount: totalFrames,
        });
        retryManifest = manifest;
        exportFingerprint = `${sourceProjectRevisionId}:${activeExportPreset}:${width}x${height}:${durationUs}:${frameRate}:${videoBitrate}:${audio.sampleRate}:${audio.channels}:${audio.bitrate}`;
        if (frameRateRational !== undefined)
          exportFingerprint += `:${frameRateRational.num}/${frameRateRational.den}`;
        if (sourceRange !== undefined)
          exportFingerprint += `:range:${sourceRange.startUs}-${sourceRange.endUs}`;
        if (sourceRangeInput !== undefined)
          exportFingerprint += `:marks:${sourceRangeInput.startUs}-${sourceRangeInput.endUs}`;
        if (audioNormalization !== undefined) exportFingerprint += `:${audioNormalization}`;
        if (videoCodec !== undefined) exportFingerprint += `:${videoCodec}`;
        if (
          retryEntry !== undefined &&
          (retryEntry.projectId !== projectId ||
            retryEntry.fingerprint !== exportFingerprint ||
            JSON.stringify(retryEntry.manifest) !== JSON.stringify(retryManifest))
        )
          throw new Error('The project changed since this export attempt. Start a new export.');
        retryInputsAccepted = true;
        const cameraId = compositionV1?.activeCameraId;
        const objectsById = exportVisualProject.visualObjects as Readonly<
          Record<string, VisualObjectV1>
        >;
        const exportHiddenClipIds = hiddenClipIds(exportTimelineProject, exportVisualProject);
        const buildFrame = (
          timeUs: number,
          visibleObjects: readonly VisualObjectV1[],
          nestedTransition?: ExportTransitionOccurrence,
        ) => {
          const resolved: ResolvedObject[] = visibleObjects.map((object) => ({
            object,
            transform: evaluateCameraExpressionTransform(
              object.id,
              cameraId,
              objectsById,
              timeUs,
              height,
              exportVisualProject.propertyAnimations,
            ).transform,
          }));
          return withCaptionBurnInNodes(
            buildRenderFrameIR(compositionV1?.id ?? 'root', timeUs, width, height, resolved, {
              ...renderFrameOptions(
                exportVisualProject,
                exportTimelineProject,
                timeUs,
                exportImageSizes,
                exportHiddenClipIds,
                false,
                nestedTransition ?? null,
              ),
            }),
            exportVisualProject,
            exportHiddenClipIds,
          );
        };
        const clipsByBoundary = playableTimelineClips;
        const transitionPartnerIds = new Set(
          transitionsWithoutMissingClips(
            exportVisualProject.transitions ?? [],
            exportHiddenClipIds,
          ).flatMap((transition) => [transition.leftClipId, transition.rightClipId]),
        );
        const transitionPartnerClips = allTimelineClips.filter((clip) =>
          transitionPartnerIds.has(clip.id),
        );
        const exportClips = filterMissingExportOccurrences(
          [...clipsByBoundary, ...transitionPartnerClips].filter(
            (clip, index, clips) =>
              clips.findIndex(
                (candidate) =>
                  exportOccurrenceKey(candidate.compositionPath, savedExportRevision) ===
                  exportOccurrenceKey(clip.compositionPath, savedExportRevision),
              ) === index,
          ),
          missingVisualOccurrences,
          savedExportRevision,
        );
        const transitionOccurrences = indexExportOccurrences(exportClips, savedExportRevision);
        const nestedParentPaths = [
          ...new Map(
            exportClips
              .filter((clip) => clip.compositionPath.length > 1)
              .map((clip) => {
                const path = clip.compositionPath.slice(0, -1);
                return [exportOccurrenceKey(path, savedExportRevision), path] as const;
              }),
          ).values(),
        ];
        const hasHtmlScenes = Object.values(exportVisualProject.visualObjects).some(
          (object) => object.kind === 'html-scene',
        );
        const hasLiveScene3dClips = allTimelineClips.some(
          (clip) =>
            timelineElementKindForClip(clip, exportElementKinds) === 'scene3d' &&
            isSyntheticScene3dAssetRecord(exportVisualProject.assets[clip.assetId]),
        );
        // Only scan frame samples when no playable or accepted-missing visual already satisfies the gate.
        const hasVisibleOverlays =
          exportClips.length === 0 && missingVisualIds.size === 0
            ? exportHasVisibleOverlays({
                project: exportVisualProject,
                timeline: exportTimelineProject,
                hiddenClipIds: exportHiddenClipIds,
                drawableImageIds,
                imageBitmaps: exportImageBitmaps,
                durationUs,
                frameRate,
                frameCount: totalFrames,
                ...(markedPlan === undefined
                  ? {}
                  : {
                      sampleTimeUs: (index: number) =>
                        markedFrameTime(markedPlan!, index, frameRateRational === undefined),
                    }),
              })
            : false;
        if (
          !hasLiveScene3dClips &&
          exportLacksVisualSource(exportClips.length, hasVisibleOverlays, missingVisualIds.size)
        )
          throw new Error('No playable visual clips are available for export');
        // Audio lanes use video leaves in the timeline model, but have no visual
        // boundary. Keep their mix inputs independent of visual preparation.
        const occurrenceAudio = createExportOccurrenceAudioBindings(
          sourcedTimelineClips,
          savedExportRevision,
          exportAudioState,
          exportTimelineProject,
          (clip) =>
            savedExportRevision !== undefined &&
            isAuthoredVideoCurveAudioCandidate(
              clip,
              exportVisualProject.assets[clip.assetId],
              exportAudioState.clips[clip.id],
            ),
        );
        const audioMixClips = selectExportAudioClips(
          filterMissingExportOccurrences(
            sourcedTimelineClips,
            missingAudioOccurrences,
            savedExportRevision,
          ),
          exportVisualProject.assets,
          {},
          {
            allowRemappedForVerifiedEditorExport: true,
            configForClip: (clip) => occurrenceAudio.get(occurrenceAudio.key(clip)).config,
          },
        ).filter(
          (clip) =>
            markedDependencies === undefined ||
            markedDependencies.audioKeys.has(
              exportOccurrenceKey(clip.compositionPath, savedExportRevision),
            ),
        );
        // Keep each timeline occurrence through source preflight.
        const visualClips = new Set(exportClips);
        const audioClips = new Set(audioMixClips);
        const preparationClips = new Set([...visualClips, ...audioClips]);
        const exportClipPreflight = [...preparationClips].map((clip) => {
          const clipAudioConfig = occurrenceAudio.get(occurrenceAudio.key(clip)).config;
          const visualAssetId = visualClips.has(clip)
            ? playbackAssetId(exportVisualProject, clip)
            : (clipAudioConfig.sourceAssetId ?? clip.assetId);
          // If the user accepted a missing alternate audio source, this clip is omitted from the
          // audio mix. Preflight only its visual source so it can still be drawn normally.
          const audioAssetId = missingAudioOccurrences.has(
            exportOccurrenceKey(clip.compositionPath, savedExportRevision),
          )
            ? visualAssetId
            : (clipAudioConfig.sourceAssetId ?? clip.assetId);
          return {
            ...createExportClipSourcePreflight({
              clipId: clip.id,
              clipName: 'name' in clip && typeof clip.name === 'string' ? clip.name : undefined,
              visualAssetId,
              visualAssetDisplayName: exportVisualProject.assets[visualAssetId]?.displayName,
              audioAssetId,
              audioAssetDisplayName: exportVisualProject.assets[audioAssetId]?.displayName,
            }),
            compositionPath: clip.compositionPath,
          };
        });
        const exportClipPreflightByOccurrence = new Map(
          exportClipPreflight.map(
            (clip) =>
              [exportOccurrenceKey(clip.compositionPath, savedExportRevision), clip] as const,
          ),
        );
        setExportStatus('Preflighting export media sources…');
        setExportProgress(0.04);
        const preflightSources = await preflightExportOccurrenceSources(
          exportClipPreflight,
          savedExportRevision,
          (assetId) =>
            preloadStage('resolving source', () => exportMediaResolver.resolveForExport(assetId)),
        );
        recordExportEntry({
          id: entryId,
          projectId,
          filename: exportFilename,
          status: 'running',
          cacheState: 'none',
          startedAt,
          mimeType: selectedMimeType,
          fingerprint: exportFingerprint,
          revision: sourceRevision,
          presetId: activeExportPreset,
          manifest: retryManifest,
          producer: 'browser-staged-preview-export',
          ...(stagedExportAssetId === undefined ? {} : { stagedAssetId: stagedExportAssetId }),
          ...(internalCleanupUnconfirmed ? { internalCleanupUnconfirmed: true as const } : {}),
        });
        operationLedger.begin({
          id: entryId,
          type: 'export',
          fingerprint: exportFingerprint,
          revision: sourceRevision,
        });
        operationStarted = true;

        setExportStatus('Preloading preview-equivalent video and audio…');
        setExportProgress(0.05);
        const audioContext = new AudioContext({ sampleRate: audio.sampleRate });
        activeAudioContext = audioContext;
        const mixInterval = {
          sampleRate: audioContext.sampleRate,
          channels: 2,
          outputInterval: 'absolute-frame',
          startUs: exportAudioMixStartUs(
            markedPlan?.sourceRange.startUs ?? 0,
            occurrenceAudio.buses,
            busEffects,
          ),
          ...(busEffects.size === 0 ? {} : { busEffects }),
          endUs: markedPlan?.sourceRange.endUs ?? durationUs,
        } as const;
        const maxSourceBytes = preflightExportPcm(
          mixInterval,
          audioMixClips.filter((clip) => clip.isTrackMuted !== true),
          occurrenceAudio.buses.some((bus) => bus.track !== undefined),
          (clip) => occurrenceAudio.get(occurrenceAudio.key(clip)),
        );
        const audioDestination = audioContext.createMediaStreamDestination();
        // Video elements opened late, for a clip whose forward-only source had to give up because
        // its source times went backwards. Keyed by occurrence and saved revision.
        const seekFallbacks = new Map<
          string,
          {
            readonly video: HTMLVideoElement;
            readonly decoder: ReturnType<typeof createHtmlMediaDecoder>;
          }
        >();
        const exportMedia: Array<{
          readonly clip: RootTimelineVideoClip;
          readonly video: HTMLVideoElement | undefined;
          readonly decoder: ReturnType<typeof createHtmlMediaDecoder> | undefined;
          /** Frame length and timestamp tolerance of the source; seeks aim at the middle of a frame. */
          readonly seekTiming: SeekFrameTiming | undefined;
          /** Decodes the clip forward-only; set instead of `video` when the clip allows it. */
          readonly frameSource: ExportFrameSource | undefined;
          readonly sourceUrl: string | undefined;
          readonly stillFrame: ImageDataLike | undefined;
          readonly animatedFrameSource: AnimatedImageFrameSource | undefined;
          readonly audio: {
            readonly channelData: readonly Float32Array[];
            readonly sampleRate: number;
            readonly config: {
              readonly gain: number;
              readonly pan: number;
              readonly mute: boolean;
              readonly solo: boolean;
              readonly sourceAssetId?: string;
            };
          };
        }> = [];
        const { createSdrSourceChecker, openForwardExportFrameSource } =
          await import('./export-frame-source.js');
        const checkSdrSource = createSdrSourceChecker();
        for (const clip of preparationClips) {
          const clipAudioConfig = occurrenceAudio.get(occurrenceAudio.key(clip)).config;
          const occurrenceKey = exportOccurrenceKey(clip.compositionPath, savedExportRevision);
          const preflightSource = preflightSources.get(occurrenceKey);
          const clipPreflight = exportClipPreflightByOccurrence.get(occurrenceKey);
          if (preflightSource === undefined || clipPreflight === undefined)
            throw new Error(`Export source preflight did not prepare ${clip.id}`);
          const source = preflightSource.visualSource;
          const audioSource = preflightSource.audioSource;
          const assetKind = exportVisualProject.assets[clip.assetId]?.kind ?? 'video';
          let video: HTMLVideoElement | undefined;
          let decoder: ReturnType<typeof createHtmlMediaDecoder> | undefined;
          let seekTiming: SeekFrameTiming | undefined;
          let frameSource: ExportFrameSource | undefined;
          let stillFrame: ImageDataLike | undefined;
          let animatedFrameSource: AnimatedImageFrameSource | undefined;
          if (visualClips.has(clip) && assetKind !== 'audio' && assetKind !== 'image')
            await preloadStage('checking source color', (signal) =>
              checkSdrSource(source.url, signal),
            );
          try {
            if (visualClips.has(clip) && assetKind !== 'audio') {
              if (assetKind === 'image') {
                abortController.signal.throwIfAborted();
                const declaredAnimation =
                  exportVisualProject.assets[clip.assetId]?.descriptor?.animation;
                const imageResponse = await fetch(source.url, { signal: abortController.signal });
                if (!imageResponse.ok)
                  throw new Error(`Unable to fetch export image ${clip.assetId}`);
                const imageBlob = await imageResponse.blob();
                const animation =
                  declaredAnimation ?? inspectImageAnimation(await imageBlob.arrayBuffer());
                if (animation !== undefined) {
                  setExportStatus('Decoding animated image…');
                  animatedFrameSource = await createAnimatedImageFrameSource(imageBlob, animation);
                  exportMediaCleanup.push({ animated: animatedFrameSource });
                } else {
                  stillFrame = await decodeStillFrame(source.url);
                }
                abortController.signal.throwIfAborted();
              } else {
                // Decode forward once. Seeking a video element for every output frame makes the
                // browser re-decode from the previous keyframe each time, which ran a four-minute
                // clip at about half of real time. A reversed clip, or a reverse time remap, walks
                // its source backwards, so it goes straight to the seeking path.
                if (clip.reversed !== true && clip.timeRemap?.direction !== 'reverse') {
                  setExportStatus('Opening video…');
                  frameSource = await openForwardExportFrameSource(
                    source.url,
                    clip.assetId,
                    abortController.signal,
                  );
                }
                if (frameSource !== undefined) {
                  // If this clip later hands over to seeking, it aims at the same frames.
                  seekTiming = frameSource.seekTiming;
                  exportMediaCleanup.push({ frameSource });
                } else {
                  video = document.createElement('video');
                  exportMediaCleanup.push({ video });
                  setExportStatus('Loading detached video…');
                  await loadDetachedVideo(video, source.url, abortController.signal);
                  setExportStatus('Seeking video…');
                  await seekExportDetachedVideo(video, clip.sourceInUs, abortController.signal);
                  // Loaded on demand with the forward decoder, so mediabunny stays out of the main chunk.
                  const { readSourceFrameTimingWithin } = await import('./export-source-frame.js');
                  // Bounded: a stalled read gives up after the preload limit and the clip seeks nominally.
                  seekTiming = await readSourceFrameTimingWithin(
                    source.url,
                    abortController.signal,
                    EXPORT_PRELOAD_TIMEOUT_MS,
                  );
                  const captureCanvas = document.createElement('canvas');
                  captureCanvas.width = 0;
                  captureCanvas.height = 0;
                  decoder = createHtmlMediaDecoder(video, captureCanvas);
                }
              }
            }
          } catch (error) {
            if (error instanceof DOMException && error.name === 'AbortError') throw error;
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(
              formatExportClipAssetFailure(clipPreflight, 'visual', 'prepare', detail),
              { cause: error },
            );
          }
          // Only the window the clip plays is decoded (export-audio-window.ts). A muted clip is left
          // out of the mix, so it is silent without fetching or decoding anything.
          const clipTiming = { ...clip, playbackRate: normalizePlaybackRate(clip.playbackRate) };
          const selection = {
            occurrence: {
              rootStartUs: clip.startUs,
              clipOffsetUs: 0,
              durationUs: clip.durationUs,
            },
          };
          const { firstFrame, endFrame } = remappedAudioOutputFrames(clip, audioContext.sampleRate);
          let channelData: readonly Float32Array[];
          if (
            audioClips.has(clip) &&
            (clip.isTrackMuted !== true || clip.timeRemap !== undefined)
          ) {
            try {
              if (clip.timeRemap !== undefined) {
                const { prepareSavedRemappedAudio } =
                  await import('./export-saved-remapped-audio.js');
                channelData = await preloadStage(
                  'decoding authored audio',
                  (signal) =>
                    prepareSavedRemappedAudio({
                      clip,
                      source: audioSource,
                      revision: savedExportRevision,
                      replacementAssetId: clipAudioConfig.sourceAssetId,
                      outputSampleRate: audioContext.sampleRate,
                      muted: clip.isTrackMuted === true,
                      signal,
                      assertCurrent: assertExportCurrent,
                    }),
                  EXPORT_AUDIO_DECODE_TIMEOUT_MS,
                );
              } else if (firstFrame === endFrame) {
                channelData = [new Float32Array(0)];
              } else {
                // A Blob points at the file on disk; arrayBuffer() would copy all of it into memory.
                const authoredAudioBlob = await preloadStage(
                  'fetching authored audio bytes',
                  async (signal) => {
                    const audioResponse = await fetch(audioSource.url, { signal });
                    if (!audioResponse.ok)
                      throw new Error(
                        `Unable to fetch export audio for ${clipPreflight.audioAssetId}`,
                      );
                    return audioResponse.blob();
                  },
                );
                const decodedAudio = await preloadStage(
                  'decoding authored audio',
                  async (signal) => {
                    // Loaded on demand, as the video frame source is.
                    const { decodeExportAudioWindow } = await import('./export-audio-window.js');
                    return decodeExportAudioWindow({
                      blob: authoredAudioBlob,
                      maxSourceBytes,
                      clip: clipTiming,
                      selection,
                      outputSampleRate: audioContext.sampleRate,
                      label:
                        clipPreflight.audioAssetLabel ?? clipPreflight.audioAssetId ?? clip.assetId,
                      signal,
                    });
                  },
                  EXPORT_AUDIO_DECODE_TIMEOUT_MS,
                );
                // A source with no audio track is silent for its clip.
                channelData =
                  decodedAudio === undefined
                    ? silentExportAudioChannels(clipTiming, audioContext.sampleRate, selection)
                    : prepareExportAudioChannels(
                        decodedAudio.channels,
                        decodedAudio.sampleRate,
                        audioContext.sampleRate,
                        clipTiming,
                        decodedAudio.firstSample,
                        selection,
                      );
              }
            } catch (error) {
              if (error instanceof DOMException && error.name === 'AbortError') throw error;
              const detail = error instanceof Error ? error.message : String(error);
              throw new Error(
                formatExportClipAssetFailure(clipPreflight, 'audio', 'prepare', detail),
                { cause: error },
              );
            }
          } else {
            channelData = [new Float32Array(0)];
          }
          exportMedia.push({
            clip,
            video,
            decoder,
            seekTiming,
            frameSource,
            sourceUrl: frameSource === undefined ? undefined : source.url,
            stillFrame,
            animatedFrameSource,
            audio: {
              channelData,
              sampleRate: audioContext.sampleRate,
              config: clipAudioConfig,
            },
          });
        }
        const mediaForClip = new Map(
          exportMedia
            .filter((media) => visualClips.has(media.clip))
            .map((media) => [
              exportOccurrenceKey(media.clip.compositionPath, savedExportRevision),
              media,
            ]),
        );
        // For a clip decoded forward-only whose source times went backwards: stop the forward
        // decoder and continue with a video element that is sought for each frame.
        const openSeekFallback = async (
          media: (typeof exportMedia)[number],
        ): Promise<{
          readonly video: HTMLVideoElement;
          readonly decoder: ReturnType<typeof createHtmlMediaDecoder>;
        }> => {
          if (media.sourceUrl === undefined)
            throw new Error(`Export media for ${media.clip.id} was not prepared`);
          media.frameSource?.close();
          const video = document.createElement('video');
          exportMediaCleanup.push({ video });
          await loadDetachedVideo(video, media.sourceUrl, abortController.signal);
          const captureCanvas = document.createElement('canvas');
          captureCanvas.width = 0;
          captureCanvas.height = 0;
          const opened = { video, decoder: createHtmlMediaDecoder(video, captureCanvas) };
          setExportOccurrenceValue(seekFallbacks, media.clip, savedExportRevision, opened);
          return opened;
        };
        const audioSampleRate = audioContext.sampleRate;
        const offlineAudio = renderOfflineAudio(
          exportMedia
            .filter(
              (media) =>
                audioClips.has(media.clip) &&
                media.clip.isTrackMuted !== true &&
                media.audio.channelData[0]!.length > 0,
            )
            .map((media) => ({
              clipId: occurrenceAudio.key(media.clip),
              samples: media.audio.channelData[0]!,
              channelData: media.audio.channelData,
              startUs: media.clip.startUs,
              rootFrame: {
                firstFrame: remappedAudioOutputFrames(media.clip, audioSampleRate).firstFrame,
                sampleRate: audioSampleRate,
              },
              config: occurrenceAudio.get(occurrenceAudio.key(media.clip)).config,
              effects: occurrenceAudio
                .get(occurrenceAudio.key(media.clip))
                .effects.map((effect) => effect.effect),
            })),
          occurrenceAudio.buses,
          {
            ...mixInterval,
            automation: {
              clipAt: (occurrenceKey, timeUs, fallback) => {
                const binding = occurrenceAudio.get(occurrenceKey);
                const clipId = binding.clip.id;
                const clip = exportVisualProject.audio?.clips[clipId];
                return clip === undefined
                  ? fallback
                  : (() => {
                      const evaluated = evaluateAudioClipAtTime(
                        clip,
                        clipId,
                        exportVisualProject.propertyAnimations,
                        {
                          compositionTimeUs: timeUs,
                          audioTimelineTimeUs: timeUs,
                        },
                      );
                      return occurrenceAudio.applyAutomation(occurrenceKey, evaluated);
                    })();
              },
              busAt: (busId, timeUs, fallback) => {
                const bus = exportVisualProject.audio?.buses.find(
                  (candidate) => candidate.id === busId,
                );
                return bus === undefined
                  ? fallback
                  : evaluateAudioBusAtTime(bus, exportVisualProject.propertyAnimations, {
                      compositionTimeUs: timeUs,
                      audioTimelineTimeUs: timeUs,
                    });
              },
            },
          },
        );
        const exportAudioChannels = sliceExportAudioRange(
          offlineAudio.channelData,
          audioSampleRate,
          mixInterval,
          markedPlan?.sourceRange ?? mixInterval,
        );
        // Prefer hardware WebCodecs encoding. The browser route can select software after a
        // color check. Use the real-time recorder when offline encoding is unavailable.
        let offlineCapability: OfflineMp4Capability;
        const forceRecorderFallback =
          typeof window !== 'undefined' &&
          Boolean(
            (window as unknown as { __JOY_MEDIA_FORCE_RECORDER_FALLBACK__?: boolean })
              .__JOY_MEDIA_FORCE_RECORDER_FALLBACK__,
          );
        if (forceRecorderFallback) {
          offlineCapability = {
            ok: false,
            reason: 'Forced by __JOY_MEDIA_FORCE_RECORDER_FALLBACK__',
          };
        } else {
          try {
            const { detectOfflineMp4Capability } = await import('./offline-mp4-export.js');
            offlineCapability = await detectOfflineMp4Capability({
              width,
              height,
              frameRate,
              needsAudio: true,
              audioSampleRate,
              audioChannels: audio.channels,
              audioBitrate: audio.bitrate,
              bitrate: videoBitrate,
              browserColorParity: { signal: abortController.signal },
            });
          } catch (error) {
            offlineCapability = {
              ok: false,
              reason: error instanceof Error ? error.message : String(error),
            };
          }
        }
        abortController.signal.throwIfAborted();
        const colorFallbackStatus =
          offlineCapability.ok && offlineCapability.softwareFallbackReason === 'browser-color'
            ? ' (software encoding for color parity)'
            : '';
        if ((frameRateRational !== undefined || markedPlan !== undefined) && !offlineCapability.ok)
          throw new Error(
            `Exact frame-rate export requires offline encoding: ${offlineCapability.reason}`,
          );
        if (typeof window !== 'undefined') {
          (
            window as unknown as { __JOY_MEDIA_LAST_EXPORT_ROUTE__?: string }
          ).__JOY_MEDIA_LAST_EXPORT_ROUTE__ = offlineCapability.ok
            ? 'offline-mp4'
            : 'recorder-fallback';
        }
        if (!offlineCapability.ok)
          console.warn(
            'Offline MP4 export is unavailable; using the real-time recorder.',
            offlineCapability.reason,
          );
        // The real-time recorder plays the mix into a MediaStream; the offline encoder reads it directly.
        let recorderAudio:
          { readonly source: AudioBufferSourceNode; readonly track: MediaStreamTrack } | undefined;
        if (!offlineCapability.ok) {
          const mixedAudioBuffer = createExportAudioBuffer(
            audioContext,
            exportAudioChannels,
            audioSampleRate,
          );
          const mixedAudioSource = audioContext.createBufferSource();
          activeMixedAudioSource = mixedAudioSource;
          mixedAudioSource.buffer = mixedAudioBuffer;
          mixedAudioSource.connect(audioDestination);
          const exportAudioTrack = audioDestination.stream.getAudioTracks()[0];
          if (exportAudioTrack === undefined)
            throw new Error('Export audio mix did not produce a track');
          activeExportAudioTrack = exportAudioTrack;
          recorderAudio = { source: mixedAudioSource, track: exportAudioTrack };
        }
        await exportColorLutResolver.prepareProjectColorLuts();
        const { createBrowserPixiRenderer, waitForFrameTextFonts } =
          await import('@joy-media/renderer-pixi/browser');
        abortController.signal.throwIfAborted();
        const renderer = await createBrowserPixiRenderer({
          width,
          height,
          resolution: 1,
          resolveColorLut: exportColorLutResolver.resolveColorLut,
        });
        activeRenderer = renderer;
        const recorderCanvas = document.createElement('canvas');
        recorderCanvas.width = width;
        recorderCanvas.height = height;
        const recorderContext = recorderCanvas.getContext('2d', { colorSpace: 'srgb' });
        if (recorderContext === null)
          throw new Error('Unable to create the deterministic export capture canvas');
        activeRecorderCanvas = recorderCanvas;
        // Scene frames are captured on demand while encoding. Keeping the
        // entire movie of RGBA bitmaps in a Map made long exports consume
        // unbounded browser memory. `captureFull` returns only the current
        // frame and is released before the next frame is painted.
        exportSceneCache = hasHtmlScenes ? new HtmlSceneSurfaceCache() : undefined;
        if (hasLiveScene3dClips) {
          const sceneSurfaceMod = await import('./scene-frame-surface.js');
          exportScene3dRenderer = new sceneSurfaceMod.Scene3dFrameSurfaceRenderer();
          withSceneOccurrenceNodesFn = sceneSurfaceMod.withSceneOccurrenceNodes;
        }
        await audioContext.resume();
        setExportStatus(
          `Encoding ${totalFrames} preview-equivalent H.264/AAC frames${colorFallbackStatus}…`,
        );
        const requiredFontFamilies = [
          ...new Set(
            Object.values(exportVisualProject.visualObjects)
              .flatMap((object) =>
                object.kind === 'text'
                  ? [
                      object.textStyle?.fontFamily ?? '',
                      ...(object.textDocument?.blocks ?? []).flatMap((block) =>
                        block.runs.map((run) => run.style?.fontFamily ?? ''),
                      ),
                    ]
                  : [],
              )
              .filter((family) => family.length > 0),
          ),
        ];
        // What both encoders share: the frames, how each one is painted, and how progress shows.
        const encodeSource = {
          manifest,
          frameCount: totalFrames,
          // Offline export encodes the Pixi canvas directly; the recorder keeps the copy.
          canvas: offlineCapability.ok ? renderer.canvas : recorderCanvas,
          paintFrame: async (index: number) => {
            const timeUs =
              markedPlan === undefined
                ? Math.min(
                    durationUs - 1,
                    frameRateRational === undefined
                      ? Math.floor((index * 1_000_000) / frameRate)
                      : frameStartUs(index, frameRateRational),
                  )
                : markedFrameTime(markedPlan, index, frameRateRational === undefined);
            // A clip that ended more than a second ago (past any transition that holds its last
            // frame) no longer needs its hardware decoder. Long projects would otherwise keep one
            // decoder open per clip until the export finishes.
            for (const media of exportMedia) {
              if (
                media.frameSource !== undefined &&
                timeUs > media.clip.startUs + media.clip.durationUs + 1_000_000
              )
                media.frameSource.release();
            }
            const rootTransition = activeTransitionAt(
              exportVisualProject,
              timeUs,
              transitionClipTimes(exportTimelineProject),
              exportHiddenClipIds,
            );
            let nestedTransition: ExportTransitionOccurrence | undefined;
            if (rootTransition === undefined) {
              for (const candidate of transitionsWithoutMissingClips(
                exportVisualProject.transitions ?? [],
                exportHiddenClipIds,
              )) {
                nestedTransition = nestedParentPaths
                  .map((path) =>
                    exportTransitionOccurrenceAt(
                      exportTimelineProject,
                      candidate,
                      path,
                      transitionOccurrences,
                      savedExportRevision,
                      timeUs,
                    ),
                  )
                  .find((occurrence) => occurrence !== undefined);
                if (nestedTransition !== undefined) break;
              }
            }
            const transition = rootTransition ?? nestedTransition?.transition;
            const activeClips = activePreparedExportClipsAt(
              playableTimelineClips,
              timeUs,
              mediaForClip,
              (candidate) =>
                timelineElementKindForClip(candidate, exportElementKinds) === 'video' ? 0 : 1,
              (candidate) => exportOccurrenceKey(candidate.compositionPath, savedExportRevision),
            );
            const bitmaps = new Map<string, ImageDataLike>();
            const captureExportClip = async (
              target: RootTimelineVideoClip,
            ): Promise<VideoFrameNode | undefined> => {
              const media = getExportOccurrenceValue(mediaForClip, target, savedExportRevision);
              if (media === undefined)
                throw new Error(`Export media for ${target.id} was not prepared`);
              if (media.stillFrame !== undefined) {
                bitmaps.set(target.id, media.stillFrame);
                if (hasClipOwnedStillController(exportVisualProject, exportTimelineProject, target))
                  return undefined;
                return videoFrameNodeFromDecoded(
                  videoClipSpecAt(
                    exportVisualProject,
                    exportTimelineProject,
                    target,
                    timeUs,
                    height,
                  ),
                  {
                    assetId: target.assetId,
                    bitmap: media.stillFrame,
                    sourceTimeUs: target.sourceInUs,
                    token: `still:${target.assetId}`,
                  },
                  { width: media.stillFrame.width, height: media.stillFrame.height },
                );
              }
              if (media.animatedFrameSource !== undefined) {
                const sourceTimeUs = sourceTimeForTransitionSample(target, timeUs, transition);
                const frame = media.animatedFrameSource.frameAt(sourceTimeUs - target.sourceInUs);
                bitmaps.set(target.id, frame.bitmap);
                if (hasClipOwnedStillController(exportVisualProject, exportTimelineProject, target))
                  return undefined;
                return videoFrameNodeFromDecoded(
                  videoClipSpecAt(
                    exportVisualProject,
                    exportTimelineProject,
                    target,
                    timeUs,
                    height,
                  ),
                  {
                    assetId: target.assetId,
                    bitmap: frame.bitmap,
                    sourceTimeUs,
                    token: `animated:${target.assetId}:${frame.startUs}`,
                  },
                  {
                    width: media.animatedFrameSource.width,
                    height: media.animatedFrameSource.height,
                  },
                );
              }
              const sourceUs = sourceTimeForTransitionSample(target, timeUs, transition);
              const token = index + 1;
              let decoded: DecodedFrame | undefined;
              let intrinsic = { width: 0, height: 0 };
              if (
                media.frameSource !== undefined &&
                getExportOccurrenceValue(seekFallbacks, media.clip, savedExportRevision) ===
                  undefined
              ) {
                decoded = await media.frameSource.frameAt(sourceUs, token, abortController.signal);
                if (decoded !== undefined) intrinsic = media.frameSource.size();
              }
              if (decoded === undefined) {
                // Either the clip was prepared for seeking, or its source times went backwards
                // (speed ramps, loops) and the forward decoder gave up on it.
                const seeking =
                  getExportOccurrenceValue(seekFallbacks, media.clip, savedExportRevision) ??
                  (media.video !== undefined && media.decoder !== undefined
                    ? { video: media.video, decoder: media.decoder }
                    : await openSeekFallback(media));
                // Seek to the middle of the source frame the forward lookup would show, not to its
                // edge (export-seek-target.ts).
                const seekUs = seekUsForSource(sourceUs, media.seekTiming);
                await seekExportDetachedVideo(seeking.video, seekUs, abortController.signal);
                decoded = seeking.decoder.captureCurrentFrame(token);
                intrinsic = { width: seeking.video.videoWidth, height: seeking.video.videoHeight };
              }
              if (decoded.bitmap === undefined)
                throw new Error(
                  `Export media frame ${index} for ${target.assetId} is not drawable`,
                );
              bitmaps.set(target.id, decoded.bitmap);
              return videoFrameNodeFromDecoded(
                videoClipSpecAt(exportVisualProject, exportTimelineProject, target, timeUs, height),
                decoded,
                intrinsic,
              );
            };
            const nodes: VideoFrameNode[] = [];
            for (const clip of activeClips) {
              abortController.signal.throwIfAborted();
              const node = await captureExportClip(clip);
              if (node !== undefined) nodes.push(node);
            }
            if (transition !== undefined) {
              const resolved =
                nestedTransition ??
                exportTransitionOccurrenceAt(
                  exportTimelineProject,
                  transition,
                  [],
                  transitionOccurrences,
                  savedExportRevision,
                  timeUs,
                );
              for (const clipId of [transition.leftClipId, transition.rightClipId]) {
                if (bitmaps.has(clipId)) continue;
                const rootPartner = compositionTimeline?.tracks
                  .find((track) => track.id === transition.trackId)
                  ?.clips.find((clip) => clip.id === clipId);
                const partner =
                  resolved === undefined
                    ? rootTransition === undefined || rootPartner === undefined
                      ? undefined
                      : allTimelineClips.find(
                          (clip) =>
                            clip.compositionPath[0] === clipId &&
                            clip.isTrackHidden !== true &&
                            (rootPartner.kind === 'composition' ||
                              clip.compositionPath.length === 1),
                        )
                    : clipId === transition.leftClipId
                      ? resolved.left
                      : resolved.right;
                if (
                  partner !== undefined &&
                  hasRenderableExportMedia(
                    getExportOccurrenceValue(mediaForClip, partner, savedExportRevision) ?? {},
                  )
                ) {
                  const node = await captureExportClip(partner);
                  if (node !== undefined) nodes.push(node);
                }
              }
            }
            const visibleObjects = exportVisibleObjectsAt(
              exportVisualProject,
              exportTimelineProject,
              timeUs,
              exportHiddenClipIds,
            );
            const activeScenes = Object.fromEntries(
              visibleObjects
                .filter((object) => object.kind === 'html-scene')
                .map((object) => [object.id, object]),
            );
            const scenes =
              exportSceneCache === undefined || Object.keys(activeScenes).length === 0
                ? undefined
                : await exportSceneCache.captureFull(activeScenes, timeUs, {
                    width,
                    height,
                    signal: abortController.signal,
                    objectTimesUs: resolveHtmlSceneObjectTimesUs(
                      exportVisualProject,
                      exportTimelineProject,
                      timeUs,
                    ),
                    variables: seedSceneVariables(exportVisualProject),
                    agentHtmlScenes: (
                      exportVisualProject as {
                        readonly agentHtmlScenes?: Parameters<
                          typeof exportSceneCache.captureFull
                        >[2]['agentHtmlScenes'];
                      }
                    ).agentHtmlScenes,
                  });
            if (scenes !== undefined) {
              for (const [id, bitmap] of scenes) bitmaps.set(id, bitmap);
            }
            for (const [id, bitmap] of ownedImageCache.bitmaps(timeUs)) bitmaps.set(id, bitmap);
            const rendered3d =
              exportScene3dRenderer === undefined
                ? []
                : await exportScene3dRenderer.renderActiveOccurrences({
                    visualProject: exportVisualProject,
                    timelineProject: exportTimelineProject,
                    sample: { timeUs },
                    width,
                    height,
                    loadProjectAssetBlob: loadExportAssetBlob,
                    signal: abortController.signal,
                  });
            for (const surface of rendered3d) {
              bitmaps.set(surface.bitmapKey, surface.bitmap);
            }
            applyClipGradesToTransitionBitmaps(
              exportVisualProject,
              exportTimelineProject,
              transition,
              timeUs,
              bitmaps,
              exportColorLutResolver.resolveColorLut,
            );
            const frame = buildFrame(timeUs, visibleObjects, nestedTransition);
            const frameWithVideo = withVideoFrameNodes(frame, nodes);
            const frameWith3d =
              withSceneOccurrenceNodesFn !== undefined && rendered3d.length > 0
                ? withSceneOccurrenceNodesFn(frameWithVideo, rendered3d, width, height)
                : frameWithVideo;
            await renderExportFrameWithFonts({
              renderer,
              frame: frameWith3d,
              bitmaps,
              signal: abortController.signal,
              waitForFrameTextFonts,
            });
            // CanvasCaptureMediaStreamTrack can sample a WebGL surface before
            // its GPU work is committed on cold/software renderers. Copying
            // into a 2D staging canvas synchronizes the exact painted frame.
            // Offline export reads the Pixi canvas; only the recorder fallback needs this copy.
            if (!offlineCapability.ok) {
              recorderContext.clearRect(0, 0, width, height);
              recorderContext.drawImage(renderer.canvas, 0, 0, width, height);
            }
          },
          onProgress: (completed: number, total: number) => {
            // A React update on every frame re-renders the whole editor and slows the encode loop,
            // so the bar moves once a second (with the status line) and on the last frame.
            if (completed === total || completed % Math.max(1, Math.round(frameRate)) === 0)
              setExportProgress(0.05 + 0.93 * (completed / total));
            if (completed === total || completed % Math.max(1, Math.round(frameRate)) === 0)
              setExportStatus(
                `Encoding preview-equivalent H.264/AAC${colorFallbackStatus}… ${completed}/${total} frames`,
              );
          },
          filename: exportFilename,
          signal: abortController.signal,
        };
        // A failed offline export is reported, never silently redone with the recorder: the
        // recorder is only used when the offline encoder was not available at the start.
        const exportTextPreloadFrame = buildProjectTextFontPreloadFrame(exportVisualProject);
        const waitForExportFonts = async (families: readonly string[]): Promise<void> => {
          await waitForProjectContentFonts(families, exportVisualProject, {
            signal: abortController.signal,
          });
          if (exportTextPreloadFrame !== undefined) {
            await waitForFrameTextFonts(exportTextPreloadFrame, abortController.signal);
          }
        };
        let browserExportResult: BrowserExportResult;
        if (offlineCapability.ok) {
          const [{ exportOfflineMp4 }, { createOfflineAacTrack }] = await Promise.all([
            import('./offline-mp4-export.js'),
            import('./offline-aac-track.js'),
          ]);
          // The same font gate the recorder applies before its first frame, plus exact
          // project text/span/fallback subsets so static titles are ready before frame 0.
          await waitForExportFonts(requiredFontFamilies);
          browserExportResult = await exportOfflineMp4({
            ...encodeSource,
            capability: offlineCapability,
            audio: createOfflineAacTrack({
              channelData: exportAudioChannels,
              sampleRate: audioSampleRate,
              rootStartUs: markedPlan?.sourceRange.startUs ?? 0,
              durationUs,
              bitrate: audio.bitrate,
            }),
          });
        } else {
          if (recorderAudio === undefined)
            throw new Error('Export audio mix was not prepared for the recorder');
          const { source: mixedAudioSource, track: exportAudioTrack } = recorderAudio;
          browserExportResult = await downloadBrowserMp4({
            ...encodeSource,
            audioTrack: exportAudioTrack,
            mimeType: selectedMimeType,
            requiredFontFamilies,
            fontReadiness: waitForExportFonts,
            onRecordingStart: () => {
              mixedAudioSource.start(0);
              mixedAudioStarted = true;
              for (const media of exportMedia) {
                if (media.video === undefined) continue;
                const startVideo = () => void media.video?.play();
                if (media.clip.startUs === 0) startVideo();
                else startTimers.push(window.setTimeout(startVideo, media.clip.startUs / 1_000));
              }
            },
            autoDownload: false,
          });
        }
        if (browserExportResult.blob === undefined)
          throw new Error('Browser export did not produce a downloadable MP4');
        setExportStatus('Staging export for verification…');
        // Hashed in slices: the staged file is never copied into script memory as one buffer.
        const stagedBlob = browserExportResult.blob;
        const stagedSha256 = await sha256OfBlob(stagedBlob, { signal: abortController.signal });
        abortController.signal.throwIfAborted();
        const stagedMimeType = canonicalStagedExportMimeType(browserExportResult.mimeType);
        stagedExportAssetId = `export-source-${attemptKey}`;
        const workerJobId = `render-${attemptKey}`;
        // Persist both identities before registration. Cleanup after a reload
        // may remain unconfirmed if the original catalog witness was lost.
        recordExportEntry({
          id: entryId,
          projectId,
          filename: exportFilename,
          status: 'running',
          cacheState: 'none',
          startedAt,
          mimeType: selectedMimeType,
          fingerprint: exportFingerprint,
          revision: sourceRevision,
          presetId: activeExportPreset,
          manifest: retryManifest,
          producer: 'browser-staged-preview-export',
          workerJobId,
          stagedAssetId: stagedExportAssetId,
          ...(internalCleanupUnconfirmed ? { internalCleanupUnconfirmed: true as const } : {}),
        });
        const stagedAsset = await mediaControlPlaneClient.registerAsset(
          controlPlaneProject.controlPlaneProjectId,
          {
            id: stagedExportAssetId,
            kind: 'video',
            displayName: `${exportFilename}.stage`,
            internal: true,
            sha256: stagedSha256,
            bytes: stagedBlob.size,
            descriptor: {
              mimeType: stagedMimeType,
              width,
              height,
              durationUs,
            },
            locations: [{ kind: 'opfs-cache', ref: `export-stage-${entryId}` }],
          },
        );
        await mediaControlPlaneClient.uploadAssetOriginal(
          controlPlaneProject.controlPlaneProjectId,
          stagedAsset,
          browserExportResult.blob,
        );
        abortController.signal.throwIfAborted();
        await mediaControlPlaneClient.enqueueRenderExport(
          controlPlaneProject.controlPlaneProjectId,
          workerJobId,
          stagedExportAssetId,
          createRenderExportJobPayload({
            controlPlaneProjectId: controlPlaneProject.controlPlaneProjectId,
            frameCount: totalFrames,
            revision: sourceRevision,
            width,
            height,
            frameRate,
            ...(frameRateRational === undefined ? {} : { frameRateRational }),
            ...(sourceRange === undefined ? {} : { sourceRange }),
            ...(sourceRangeInput === undefined ? {} : { sourceRangeInput }),
            durationUs,
            preset: activeExportPreset,
            videoBitrate,
            audio,
            ...(audioNormalization === undefined ? {} : { audioNormalization }),
            ...(videoCodec === undefined ? {} : { videoCodec }),
          }),
        );
        setExportStatus('Waiting for export verification…');
        let workerJob: BrowserJob | undefined;
        // A Worker outage must surface as a retryable export failure instead
        // of leaving the editor in an unbounded polling loop.  The browser
        // encode has already completed, so a generous bounded window gives a
        // normal headless Worker time to recover without pinning the tab.
        const workerExportDeadline = Date.now() + 30 * 60_000;
        while (!abortController.signal.aborted) {
          workerJob = (
            await mediaControlPlaneClient.jobs(controlPlaneProject.controlPlaneProjectId)
          ).find((candidate) => candidate.id === workerJobId);
          if (workerJob === undefined) throw new Error('Export job disappeared');
          if (
            workerJob.state === 'completed' ||
            workerJob.state === 'failed' ||
            workerJob.state === 'canceled'
          )
            break;
          if (Date.now() >= workerExportDeadline)
            throw new Error('Export verification timed out. Check the connection and retry.');
          setExportProgress(0.98);
          await new Promise<void>((resolve, reject) => {
            let settled = false;
            const timer = window.setTimeout(() => {
              settled = true;
              abortController.signal.removeEventListener('abort', onAbort);
              resolve();
            }, 500);
            const onAbort = () => {
              if (settled) return;
              settled = true;
              window.clearTimeout(timer);
              abortController.signal.removeEventListener('abort', onAbort);
              reject(new DOMException('Aborted', 'AbortError'));
            };
            abortController.signal.addEventListener('abort', onAbort, { once: true });
          });
        }
        abortController.signal.throwIfAborted();
        if (workerJob === undefined) throw new Error('Export job was not found');
        if (workerJob.state === 'failed')
          throw new Error(workerJob.error ?? 'Export verification failed');
        if (workerJob.state === 'canceled') throw new Error('Export was canceled');
        if (workerJob.derivative === undefined)
          throw new Error('Export completed without a verified derivative');
        const remuxedBlob = await mediaControlPlaneClient.derivativeBytes(
          controlPlaneProject.controlPlaneProjectId,
          stagedExportAssetId,
          workerJob.derivative.id,
          abortController.signal,
        );
        abortController.signal.throwIfAborted();
        // The Worker already verified its own remux contract, but the browser
        // must inspect the exact final Blob it received before it can cache,
        // expose, or record the export as completed. This has no source/canvas
        // fallback and deliberately carries no creative predicates until a
        // separate runtime capture can prove them against this final artifact.
        setExportStatus('Inspecting final encoded MP4…');
        let finalVerifierRuntime: LoadedFinalEncodedExportVerifier;
        try {
          finalVerifierRuntime = await loadFinalEncodedExportVerifier();
        } catch {
          throw new FinalExportVerificationGateError(
            createFinalExportVerificationReceipt(
              { status: 'unavailable', code: 'decoder-unavailable' },
              { decoderVersion: LAZY_FINAL_ENCODED_EXPORT_DECODER_VERSION },
            ),
          );
        }
        abortController.signal.throwIfAborted();
        let finalEncodedVerification: FinalEncodedExportVerificationResult;
        try {
          finalEncodedVerification = await finalVerifierRuntime.verifier.verify({
            artifact: {
              artifactId: `final-export-${attemptKey}`,
              encoded: remuxedBlob,
            },
            expected: createFinalEncodedExportExpectation(finalEncodedVerificationManifest),
            signal: abortController.signal,
          });
        } catch (error) {
          if (abortController.signal.aborted) throw error;
          throw new FinalExportVerificationGateError(
            createFinalExportVerificationReceipt(
              { status: 'failed', code: 'decoder-failed' },
              { decoderVersion: finalVerifierRuntime.decoderVersion },
            ),
          );
        }
        if (finalEncodedVerification.status === 'cancelled')
          throw new DOMException('Export verification cancelled', 'AbortError');
        const finalVerificationReceipt = createFinalExportVerificationReceipt(
          finalEncodedVerification,
          { decoderVersion: finalVerifierRuntime.decoderVersion },
        );
        if (finalVerificationReceipt.status !== 'verified')
          throw new FinalExportVerificationGateError(finalVerificationReceipt);
        abortController.signal.throwIfAborted();
        if (
          session.projectRevisionId !== sourceProjectRevisionId ||
          session.historyCursorSequence !== sourceRevision
        )
          throw new Error('The project changed during export. Start a new export.');
        const exportResult: BrowserExportResult & { readonly blob: Blob } = {
          ...browserExportResult,
          blob: remuxedBlob,
          mimeType: 'video/mp4',
          totalBytes: remuxedBlob.size,
        };
        const durableBlob = await exportCachePromise.then((cache) =>
          cache.putVerified(entryId, exportResult.blob),
        );
        abortController.signal.throwIfAborted();
        const exportSha256 = await sha256OfBlob(durableBlob, { signal: abortController.signal });
        if (stagedExportAssetId !== undefined) {
          if (await cleanupStagedAsset(stagedExportAssetId)) stagedExportAssetId = undefined;
        }
        await assertExportCurrent(abortController.signal);
        const nativeSaveJobId = isDesktopHost()
          ? mediaControlPlaneClient.getNativeExportJobId(
              controlPlaneProject.controlPlaneProjectId,
              workerJobId,
            )
          : undefined;
        pendingExportUrl = URL.createObjectURL(durableBlob);
        if (options?.batch === undefined)
          session.synchronizeVisualProject(
            {
              ...session.visualProject,
              exportPreset: activeExportPreset,
              updatedAt: new Date().toISOString(),
            },
            { rebaseMetadata: true },
          );
        const completedEntry: ProjectExportProcessEntry = {
          id: entryId,
          projectId,
          filename: exportResult.filename,
          status: 'completed',
          cacheState: 'ready',
          startedAt,
          finishedAt: new Date().toISOString(),
          mimeType: exportResult.mimeType,
          totalBytes: exportResult.totalBytes,
          frameCount: exportResult.frameCount,
          sha256: exportSha256,
          fingerprint: exportFingerprint,
          revision: sourceRevision,
          presetId: activeExportPreset,
          manifest: retryManifest,
          producer: 'browser-staged-preview-export',
          workerJobId,
          derivativeId: workerJob.derivative.id,
          ...(nativeSaveJobId === undefined ? {} : { nativeSaveJobId }),
          verification: finalVerificationReceipt,
          ...(stagedExportAssetId === undefined ? {} : { stagedAssetId: stagedExportAssetId }),
          ...(internalCleanupUnconfirmed ? { internalCleanupUnconfirmed: true as const } : {}),
        };
        recordExportEntry(completedEntry);
        operationLedger.finish(entryId, 'completed', { resultRef: entryId });
        exportCompleted = true;
        const previousExport = lastExportRef.current;
        lastExportRef.current = { entryId, url: pendingExportUrl };
        pendingExportUrl = undefined;
        if (previousExport !== null && previousExport.url !== lastExportRef.current.url)
          exportUrlRetentionRef.current?.schedule(previousExport.url);
        if (options?.batch === undefined)
          void exportCachePromise
            .then((cache) => cache.prune(undefined, [entryId]))
            .catch(() => undefined);
        else options.batch.entryIds.push(entryId);
        setExportProgress(1);
        if (nativeSaveJobId !== undefined) {
          await deliverNativeExport(completedEntry);
        } else {
          try {
            triggerBrowserDownload(durableBlob, exportResult.filename);
            setExportStatus(undefined);
          } catch {
            setExportStatus('Export saved. Download it from Recent processes.');
          }
        }
        exportToastTimerRef.current = window.setTimeout(() => {
          setExportProgress(undefined);
        }, 450);
      } catch (error) {
        const verificationGate = isFinalExportVerificationGateError(error) ? error : undefined;
        const message = verificationGate
          ? verificationGate.message
          : error instanceof Error
            ? error.message
            : String(error);
        const cancelled =
          abortController.signal.aborted ||
          (error instanceof DOMException && error.name === 'AbortError');
        setExportStatus(
          cancelled
            ? 'Export cancelled. You can retry from Recent processes.'
            : `Export failed: ${message}`,
        );
        if (retryInputsAccepted && retryManifest !== undefined && exportFingerprint !== undefined)
          try {
            recordExportEntry({
              id: entryId,
              projectId,
              filename: exportFilename,
              status: cancelled
                ? 'interrupted-retryable'
                : verificationGate?.receipt.status === 'unavailable'
                  ? 'verification-required'
                  : 'failed',
              cacheState: 'none',
              startedAt,
              finishedAt: new Date().toISOString(),
              mimeType: selectedMimeType,
              error: cancelled ? 'cancelled by user' : message,
              fingerprint: exportFingerprint,
              revision: sourceRevision,
              presetId: activeExportPreset,
              manifest: retryManifest,
              ...(stagedExportAssetId === undefined ? {} : { stagedAssetId: stagedExportAssetId }),
              ...(internalCleanupUnconfirmed ? { internalCleanupUnconfirmed: true as const } : {}),
              ...(verificationGate === undefined || cancelled
                ? {}
                : { verification: verificationGate.receipt }),
            });
          } catch {
            // Storage quota failures must not prevent partial-output cleanup.
          }
        if (operationStarted)
          try {
            operationLedger.finish(entryId, cancelled ? 'cancelled' : 'failed', {
              error: message,
            });
          } catch {
            // Preserve the original failure and continue releasing the new partial output.
          }
        setExportProgress(undefined);
        if (cancelled) {
          exportToastTimerRef.current = window.setTimeout(() => {
            setExportStatus(undefined);
          }, 8_000);
        }
      } finally {
        options?.batch?.signal.removeEventListener('abort', abortBatchItem);
        exportImageCache?.clear();
        exportSceneCache?.destroy();
        exportScene3dRenderer?.clear();
        for (const timer of startTimers) window.clearTimeout(timer);
        if (mixedAudioStarted)
          try {
            activeMixedAudioSource?.stop();
          } catch {
            // The owning AudioContext is closed below even if the source already ended.
          }
        for (const media of exportMediaCleanup) {
          try {
            media.video?.pause();
            media.video?.removeAttribute('src');
            media.video?.load();
            media.animated?.dispose();
            media.frameSource?.close();
          } catch {
            // Continue releasing renderer and audio resources.
          }
        }
        // Revoke private OPFS URLs only after export decoders and detached videos are closed.
        try {
          exportMediaResolver.clear();
        } catch {
          // Continue releasing renderer, audio and staged output even if URL cleanup fails.
        }
        retainedExportBlobs.clear();
        try {
          activeRenderer?.destroy();
        } catch {
          // Continue releasing audio and persisted partial output.
        }
        if (activeRecorderCanvas !== undefined) {
          activeRecorderCanvas.width = 0;
          activeRecorderCanvas.height = 0;
        }
        if (activeAudioContext !== undefined && activeAudioContext.state !== 'closed')
          await activeAudioContext.close().catch(() => undefined);
        activeExportAudioTrack?.stop();
        if (!exportCompleted) {
          if (stagedExportAssetId !== undefined) {
            if (stagedExportAssetId !== lastCleanupAttemptId)
              await cleanupStagedAsset(stagedExportAssetId);
            stagedExportAssetId = undefined;
          }
          if (pendingExportUrl !== undefined) {
            try {
              revokeDetachedObjectUrl(pendingExportUrl);
            } catch {
              // The new partial URL is never published as a re-download.
            }
            pendingExportUrl = undefined;
          }
          await exportCachePromise
            .then((cache) => cache.removeVerified(entryId))
            .catch(() => undefined);
        }
        const latestEntry = exportHistoryRef.current.find(
          (entry) => entry.projectId === projectId && entry.id === entryId,
        );
        if (latestEntry !== undefined) {
          const updatedEntry = updateInternalExportCleanupEntry(
            latestEntry,
            confirmedCleanupId,
            internalCleanupUnconfirmed,
          );
          if (updatedEntry !== latestEntry) {
            try {
              recordExportEntry(updatedEntry);
            } catch {
              // A storage failure must not change the export outcome.
            }
          }
        }
        if (cleanupWarningRaised) showToast(INTERNAL_EXPORT_CLEANUP_WARNING, 'info');
        if (exportAbortRef.current === abortController) exportAbortRef.current = null;
        exportInFlightRef.current = false;
        if (options?.batch === undefined) setExporting(false);
      }
      return exportCompleted ? ('completed' as const) : ('failed' as const);
    },
    [
      audioState,
      controlPlaneProject.controlPlaneProjectId,
      currentExportOwner,
      deliverNativeExport,
      exportPreset,
      normalizeExportLoudness,
      exportVideoFormat,
      exportFrameRateChoice,
      exportMarkedRange,
      flushSaveForExport,
      mediaResolver,
      nativeSave,
      operationLedger,
      projectId,
      recordExportEntry,
      session,
      showToast,
      syncStickerBitmaps,
    ],
  );
  const runSelectionExport = useCallback(
    async (batch: SelectionExportBatch, allowMissing = false) => {
      if (selectionBatchRef.current !== batch || batch.running) return;
      batch.running = true;
      setExporting(true);
      let confirmCurrent = allowMissing;
      let outcome: 'completed' | 'prompt' | 'stopped';
      try {
        outcome = await runSelectedRangeQueue(
          batch,
          () =>
            selectionBatchRef.current === batch &&
            markedExportOwnerMatches(batch.owner, currentExportOwner()),
          async (range, index) => {
            setExportStatus(`Exporting selected range ${index + 1} of ${batch.ranges.length}…`);
            const result = await handleExport(undefined, {
              batch,
              sourceRange: range,
              ...(confirmCurrent ? { allowMissing: true, owner: batch.owner } : {}),
            });
            confirmCurrent = false;
            return result;
          },
        );
      } catch {
        outcome = 'stopped';
      } finally {
        batch.running = false;
      }
      if (selectionBatchRef.current !== batch) return;
      if (outcome === 'prompt') return;
      if (selectionBatchRef.current === batch) selectionBatchRef.current = undefined;
      setExporting(false);
      if (batch.entryIds.length > 0)
        void exportCachePromise
          .then((cache) => cache.prune(undefined, [...batch.entryIds]))
          .catch(() => undefined);
      const pendingSaves = isDesktopHost()
        ? exportHistoryRef.current.filter(
            (entry) => batch.entryIds.includes(entry.id) && entry.nativeDelivery !== 'saved',
          ).length
        : 0;
      setExportStatus((previous) =>
        outcome === 'completed'
          ? pendingSaves > 0
            ? `Verified ${batch.entryIds.length} selected ranges. Save pending MP4s in Recent processes.`
            : `Exported ${batch.entryIds.length} selected range${batch.entryIds.length === 1 ? '' : 's'}.`
          : `${previous === undefined ? '' : `${previous} `}Selected-range export stopped after ${batch.entryIds.length} of ${batch.ranges.length} outputs.`,
      );
    },
    [currentExportOwner, handleExport],
  );

  const startRequestedExport = useCallback(
    async (approved?: {
      readonly filename?: string;
      readonly filenameStem?: string;
      readonly rangeMode?: 'full' | 'in-out' | 'selected';
      readonly presetId?: ExportPresetId;
      readonly videoCodec?: 'h264' | 'hevc' | 'vp9';
      readonly normalize?: boolean;
    }) => {
      const useSelectedRanges =
        approved?.rangeMode !== undefined
          ? approved.rangeMode === 'selected'
          : exportSelectedRanges;
      if (!useSelectedRanges) {
        void handleExport(undefined, {
          ...(approved?.filename === undefined ? {} : { suggestedFilename: approved.filename }),
          ...(approved?.presetId === undefined ? {} : { presetOverride: approved.presetId }),
          ...(approved?.videoCodec === undefined
            ? {}
            : { videoCodecOverride: approved.videoCodec }),
          ...(approved?.normalize === undefined ? {} : { normalizeOverride: approved.normalize }),
          ...(approved?.rangeMode === undefined
            ? {}
            : { markedRangeOverride: approved.rangeMode === 'in-out' }),
        });
        return;
      }
      if (exportInFlightRef.current || selectionBatchRef.current !== undefined) return;
      exportInFlightRef.current = true;
      try {
        if (
          activeTimelineLocation.compositionId !== session.timelineProject.rootCompositionId ||
          activeTimelineLocation.instancePath.length !== 0
        )
          throw new Error('Select clips on the root timeline before exporting selected ranges.');
        const ranges = selectedRootExportRanges(
          session.timelineProject,
          session.visualProject,
          stateRef.current.selectedIds,
        );
        const controller = new AbortController();
        exportAbortRef.current = controller;
        setExporting(true);
        window.clearTimeout(exportToastTimerRef.current);
        setExportStatus('Confirming the project save…');
        try {
          await flushSaveForExport(controller.signal);
          controller.signal.throwIfAborted();
        } catch (error) {
          if (!controller.signal.aborted) throw error;
          setExportStatus('Export canceled.');
          return;
        } finally {
          if (exportAbortRef.current === controller) exportAbortRef.current = null;
          setExporting(false);
        }
        const batch: SelectionExportBatch = {
          owner: currentExportOwner(),
          ranges,
          controller,
          signal: controller.signal,
          preset: approved?.presetId ?? exportPreset,
          codec: approved?.videoCodec ?? exportVideoFormat,
          normalize: approved?.normalize ?? normalizeExportLoudness,
          rateChoice: exportFrameRateChoice,
          ...(approved?.filenameStem === undefined ? {} : { filenameStem: approved.filenameStem }),
          id: `selection-${crypto.randomUUID()}`,
          index: 0,
          entryIds: [],
          running: false,
        };
        selectionBatchRef.current = batch;
        exportInFlightRef.current = false;
        void runSelectionExport(batch);
      } catch (error) {
        setExportStatus(`Export failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (selectionBatchRef.current === undefined) exportInFlightRef.current = false;
      }
    },
    [
      activeTimelineLocation,
      currentExportOwner,
      exportFrameRateChoice,
      exportPreset,
      exportSelectedRanges,
      exportVideoFormat,
      flushSaveForExport,
      handleExport,
      normalizeExportLoudness,
      runSelectionExport,
      session,
    ],
  );

  const cancelExport = useCallback(() => {
    const batch = selectionBatchRef.current;
    batch?.controller.abort();
    exportAbortRef.current?.abort();
    if (batch !== undefined && exportAbortRef.current === null) {
      selectionBatchRef.current = undefined;
      setMissingExportPrompt(undefined);
      setExporting(false);
      if (batch.entryIds.length > 0)
        void exportCachePromise
          .then((cache) => cache.prune(undefined, [...batch.entryIds]))
          .catch(() => undefined);
      setExportStatus(
        `Selected-range export stopped after ${batch.entryIds.length} of ${batch.ranges.length} outputs.`,
      );
    }
  }, []);
  const issueAgentPanelCommand = useCallback(
    (type: AgentPanelCommandType, capability?: 'edit' | 'creative-brief', runId?: string) => {
      setAgentPanelCommand((current) => ({
        serial: (current?.serial ?? 0) + 1,
        type,
        ...(capability === undefined ? {} : { capability }),
        ...(runId === undefined ? {} : { runId }),
      }));
    },
    [],
  );
  const workbenchFocus = useRef(
    new Map<
      string,
      {
        element: HTMLElement;
        key: string | null;
        tab: string | null;
        selection: {
          value: string;
          start: number | null;
          end: number | null;
          direction: 'forward' | 'backward' | 'none' | null;
        } | null;
      }
    >(),
  );
  useEffect(() => {
    let owner: { panelId: string; element: HTMLElement } | undefined;
    const remember = (panelId: string, element: HTMLElement) => {
      const input =
        element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
          ? element
          : null;
      const selector = WORKBENCH_CONTENT_ROOTS[panelId];
      const root = selector === undefined ? null : element.closest<HTMLElement>(selector);
      workbenchFocus.current.set(panelId, {
        element,
        key: root === null ? null : workbenchFocusKey(root, element),
        tab:
          root
            ?.querySelector('[data-panel-tab-id][aria-selected="true"]')
            ?.getAttribute('data-panel-tab-id') ?? null,
        selection:
          input === null
            ? null
            : {
                value: input.value,
                start: input.selectionStart,
                end: input.selectionEnd,
                direction: input.selectionDirection,
              },
      });
    };
    const entered = (event: FocusEvent) => {
      const element = event.target;
      const panelId =
        element instanceof HTMLElement
          ? Object.entries(WORKBENCH_CONTENT_ROOTS).find(
              ([, selector]) => element.closest(selector) !== null,
            )?.[0]
          : undefined;
      if (
        element instanceof HTMLElement &&
        element.closest('.workspace') !== null &&
        panelId !== undefined
      ) {
        owner = { panelId, element };
        remember(panelId, element);
      } else {
        owner = undefined;
      }
    };
    const left = (event: FocusEvent) => {
      if (owner !== undefined && event.target === owner.element) {
        remember(owner.panelId, owner.element);
        owner = undefined;
      }
    };
    const cancelPendingFocus = () => {
      pendingPanelFocusCycleRef.current = undefined;
      workbenchFocusRequest.current += 1;
    };
    document.addEventListener('focusin', entered);
    document.addEventListener('focusout', left);
    document.addEventListener('pointerdown', cancelPendingFocus, true);
    document.addEventListener('keydown', cancelPendingFocus, true);
    return () => {
      pendingPanelFocusCycleRef.current = undefined;
      workbenchFocusRequest.current += 1;
      document.removeEventListener('focusin', entered);
      document.removeEventListener('focusout', left);
      document.removeEventListener('pointerdown', cancelPendingFocus, true);
      document.removeEventListener('keydown', cancelPendingFocus, true);
    };
  }, []);
  /** Moves keyboard focus into a dock panel once its tab is showing (Window > Focus <panel>). */
  const focusPanelContent = useCallback(
    (
      panelId: string | DestinationRequest,
      restoreLast = false,
      guard?: () => boolean,
      dockContent?: () => HTMLElement | null,
    ) => {
      const routeRequest =
        typeof panelId === 'string'
          ? captureDestinationRequest(panelId, readDestinationContext(), {
              focus: restoreLast ? 'restore-last' : 'first-control',
            })
          : panelId;
      const resolved = resolvePanelDestination(routeRequest);
      if (resolved.status !== 'ready' || resolved.destination.focus === 'preserve') return;
      const { dockPanelId, focus } = resolved.destination;
      const shouldRestoreLast = focus === 'restore-last';
      const routeIsCurrent = () =>
        resolvePanelDestination(routeRequest).status === 'ready' &&
        (guard === undefined || guard());
      const label = panelLabel(dockPanelId);
      // A moment later, so a closing palette or menu has given focus back before this takes it.
      window.setTimeout(() => {
        if (!routeIsCurrent()) return;
        const content = dockContent?.();
        if (content === null) return;
        const preferred = shouldRestoreLast
          ? WORKBENCH_CONTENT_ROOTS[dockPanelId]
          : WINDOW_MENU_PANEL_CONTENT[dockPanelId];
        const direct =
          preferred === undefined
            ? undefined
            : Array.from((content ?? document).querySelectorAll<HTMLElement>(preferred)).find(
                (element) =>
                  element.getClientRects().length > 0 &&
                  element.closest('[hidden],[inert]') === null &&
                  element.closest('.workspace') !== null,
              );
        if (preferred !== undefined && direct === undefined && content === undefined) return;
        const root =
          direct ??
          content ??
          Array.from(document.querySelectorAll<HTMLElement>('[aria-label]')).find(
            (element) =>
              element.getAttribute('aria-label') === label &&
              element.offsetWidth > 0 &&
              element.closest('.app-menubar, .workspace-switcher, .palette, .header-group') ===
                null,
          );
        if (root === undefined) return;
        const saved = shouldRestoreLast ? workbenchFocus.current.get(dockPanelId) : undefined;
        if (saved !== undefined) {
          const restore = () => {
            if (!routeIsCurrent()) return false;
            const previous =
              saved.element.isConnected && root.contains(saved.element)
                ? saved.element
                : findWorkbenchFocus(root, saved.key);
            if (
              previous === undefined ||
              previous.getClientRects().length === 0 ||
              previous.matches(':disabled') ||
              previous.closest('[hidden],[inert]') !== null
            )
              return false;
            previous.focus({ preventScroll: true });
            const selection = saved.selection;
            if (
              (previous instanceof HTMLInputElement || previous instanceof HTMLTextAreaElement) &&
              selection !== null &&
              previous.value === selection.value &&
              selection.start !== null &&
              selection.end !== null
            ) {
              try {
                previous.setSelectionRange(
                  selection.start,
                  selection.end,
                  selection.direction ?? undefined,
                );
              } catch {
                /* Non-text input. */
              }
            }
            return document.activeElement === previous;
          };
          if (restore()) return;
          if (saved.tab !== null) {
            const tab = Array.from(
              root.querySelectorAll<HTMLButtonElement>('[data-panel-tab-id][role="tab"]'),
            ).find((button) => button.getAttribute('data-panel-tab-id') === saved.tab);
            if (
              tab !== undefined &&
              tab.getAttribute('aria-selected') !== 'true' &&
              !tab.disabled
            ) {
              // Restore a local section, not a project operation. The original control
              // may remount on the next render; never override a newer owner action.
              tab.click();
              window.requestAnimationFrame(() => {
                if (!routeIsCurrent()) return;
                if (!restore() && tab.isConnected) tab.focus({ preventScroll: true });
              });
              return;
            }
          }
        }
        focusPanelEntry(root);
      }, 80);
    },
    [readDestinationContext, resolvePanelDestination],
  );
  const openWorkbench = useCallback(
    (id: EditorWorkbench) => {
      const route = EDITOR_WORKBENCHES.find((entry) => entry.id === id);
      if (route === undefined) return;
      const invokingFocus = document.activeElement;
      const routeRequest = captureDestinationRequest(route.panel, readDestinationContext(), {
        focus: 'restore-last',
      });
      const destination = activatePanel(routeRequest);
      if (destination === undefined) return;
      workbenchHandoffUntil.current = performance.now() + 110;
      const request = ++workbenchFocusRequest.current;
      const target = destination.dockPanelId;
      focusPanelContent(
        routeRequest,
        true,
        () =>
          workbenchFocusRequest.current === request &&
          workbenchPopupRef.current === null &&
          dockviewApiRef.current?.activePanel?.id === target &&
          (document.activeElement === invokingFocus || document.activeElement === document.body),
      );
    },
    [activatePanel, focusPanelContent, readDestinationContext],
  );
  const dockFocusInputOwned = useCallback(
    () =>
      workbenchPopupRef.current !== null ||
      dockFocusDialogRef.current ||
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"]',
        ),
      ).some(
        (overlay) =>
          overlay.getClientRects().length > 0 &&
          overlay.closest('[hidden],[inert],[aria-hidden="true"]') === null &&
          getComputedStyle(overlay).visibility !== 'hidden',
      ),
    [],
  );
  const cyclePanelFocus = useCallback(
    (reverse: boolean): boolean => {
      if (dockFocusInputOwned()) return false;
      const active = document.activeElement;
      if (
        active instanceof Element &&
        active.matches('[data-monitor-text-editor], [data-monitor-draft-editor]')
      ) {
        const save = document.querySelector<HTMLButtonElement>('[data-monitor-draft-save]');
        if (save !== null) {
          save.focus();
          return true;
        }
      }
      const api = dockviewApiRef.current;
      if (api === null) return false;
      const visible = api.groups.flatMap((group) => {
        const panel = group.activePanel;
        return group.api.getWindow() === window && panel?.api.isVisible
          ? [{ element: group.element, id: panel.id }]
          : [];
      });
      // Tab can reach a group header without activating that group in Dockview.
      const focusedPanel = visible.find(({ element }) => element.contains(active));
      const next = nextVisibleDockPanel(
        visible.map(({ id }) => id),
        focusedPanel?.id ?? api.activePanel?.id,
        reverse,
      );
      if (next === undefined) return false;
      const panel = api.getPanel(next);
      if (panel === undefined || !panel.api.isVisible) return false;
      panel.api.setActive();
      // A deferred keyboard handoff must not override a newer owner action,
      // popup, workspace, or panel activation. Dockview may synchronously
      // transfer focus while activating the panel, so capture it afterwards.
      workbenchHandoffUntil.current = performance.now() + 110;
      const request = ++workbenchFocusRequest.current;
      const focusAfterActivation = document.activeElement;
      focusPanelContent(
        next,
        false,
        () =>
          workbenchFocusRequest.current === request &&
          !dockFocusInputOwned() &&
          dockviewApiRef.current === api &&
          api.activePanel?.id === next &&
          panel.api.isVisible &&
          (document.activeElement === focusAfterActivation ||
            (focusAfterActivation !== null &&
              !focusAfterActivation.isConnected &&
              document.activeElement === document.body)),
        () => panel.group.element.querySelector<HTMLElement>(':scope > .dv-content-container'),
      );
      return true;
    },
    [dockFocusInputOwned, focusPanelContent],
  );
  // Menu and command-palette invocations run while their popup still owns input.
  // Arm a guarded handoff and execute it once React commits the popup dismissal.
  const requestPanelFocusCycle = useCallback(
    (reverse: boolean): boolean => {
      const openPopup = workbenchPopupRef.current;
      if (openPopup !== null) {
        if (dockFocusDialogRef.current || dockviewApiRef.current === null) return false;
        const request = ++workbenchFocusRequest.current;
        pendingPanelFocusCycleRef.current = {
          request,
          reverse,
          closingPopupId: openPopup,
        };
        return true;
      }
      pendingPanelFocusCycleRef.current = undefined;
      return cyclePanelFocus(reverse);
    },
    [cyclePanelFocus],
  );
  useEffect(() => {
    const pending = pendingPanelFocusCycleRef.current;
    if (pending === undefined) return;
    if (openPopupId !== null) {
      if (openPopupId !== pending.closingPopupId) {
        pendingPanelFocusCycleRef.current = undefined;
      }
      return;
    }
    pendingPanelFocusCycleRef.current = undefined;
    if (workbenchFocusRequest.current !== pending.request) return;
    cyclePanelFocus(pending.reverse);
  }, [openPopupId, cyclePanelFocus]);

  useEffect(() => {
    const onFocusCycle = (event: KeyboardEvent) => {
      const target = event.target;
      const withinPopup =
        dockFocusInputOwned() ||
        (target instanceof Element &&
          target.closest(
            '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"]',
          ) !== null);
      const direction = dockFocusCycleDirection(event, withinPopup);
      if (direction !== 0 && cyclePanelFocus(direction < 0)) event.preventDefault();
    };
    window.addEventListener('keydown', onFocusCycle);
    return () => window.removeEventListener('keydown', onFocusCycle);
  }, [cyclePanelFocus, dockFocusInputOwned]);

  const showAgentTarget = useCallback(
    (target: JoyAgentTarget, automatic = false) => {
      const previous = pendingWorkbenchFollow.current;
      const reusingPending =
        automatic &&
        previous?.runId === followedAgentRunIdRef.current &&
        agentTargetIdentity(previous?.target) === agentTargetIdentity(target);
      const targetEntry = destinationEntryForTarget(target);
      const request =
        reusingPending && previous !== undefined
          ? previous.request
          : captureDestinationRequest(targetEntry, readDestinationContext(), {
              ...(target.sectionId === undefined ? {} : { sectionId: target.sectionId }),
              ...(targetEntry === 'timeline' && target.entity !== undefined
                ? { target: target.entity }
                : {}),
            });
      const resolved = resolvePanelDestination(request);
      if (resolved.status !== 'ready') {
        if (reusingPending) pendingWorkbenchFollow.current = undefined;
        return false;
      }
      const route = resolved.destination;
      const dockId = route.dockPanelId;
      const api = dockviewApiRef.current;
      const active = document.activeElement;
      const focused = workbenchOwnerPanel(active);
      const focusedPanel = focused === undefined ? undefined : api?.getPanel(focused);
      const destination = api?.getPanel(dockId);
      const neighbour =
        api === null ? undefined : seededTabPosition(api, dockId).position?.referencePanel;
      const destinationGroup =
        destination?.group ??
        (neighbour === undefined ? undefined : api?.getPanel(neighbour)?.group);
      const replacesFocused =
        focusedPanel !== undefined &&
        followWouldReplaceWorkbench(
          focused,
          dockId,
          focusedPanel.group,
          destinationGroup,
          route.toolId,
        );
      const monitorDraft = document.querySelector('[data-monitor-draft-active]');
      const draftPanel = monitorDraft === null ? undefined : api?.getPanel('monitor');
      const replacesDraft =
        draftPanel !== undefined &&
        followWouldReplaceWorkbench(
          'monitor',
          dockId,
          draftPanel.group,
          destinationGroup,
          route.toolId,
        );
      const activeInJoyCodeComposer =
        active instanceof HTMLElement &&
        active.closest('.joy-code-composer, .joy-code-footer, .joy-composer-shell') !== null;
      const protectedInteraction =
        (!activeInJoyCodeComposer && destinationInputOwnsFocus(active)) ||
        workbenchPopupRef.current !== null ||
        performance.now() < workbenchHandoffUntil.current ||
        (active instanceof HTMLElement &&
          active.closest(
            '[role="dialog"],[role="alertdialog"],[aria-modal="true"],[role="menu"]',
          ) !== null);
      // Automatic Follow must not destroy the focused control (including portaled Scopes).
      // Explicit Show Target is a separate, intentional owner action.
      if (automatic && (replacesFocused || replacesDraft || protectedInteraction)) {
        const runId = followedAgentRunIdRef.current;
        if (runId !== undefined) {
          const prior = pendingWorkbenchFollow.current;
          if (
            prior?.runId !== runId ||
            agentTargetIdentity(prior.target) !== agentTargetIdentity(target)
          ) {
            pendingWorkbenchFollow.current = { target, runId, request };
            // Schedule an initial retry even if no focus/popup event follows
            // this first deferral. Repeated deferrals of the same target do not spin.
            setFollowRetryVersion((version) => version + 1);
          }
        }
        return false;
      }
      if (
        automatic ||
        agentTargetIdentity(pendingWorkbenchFollow.current?.target) === agentTargetIdentity(target)
      )
        pendingWorkbenchFollow.current = undefined;
      if (activatePanel(request) === undefined) return false;
      // Automatic events carry no occurrence path. Only an explicit Show Target
      // can bind an entity to the owner's current occurrence and presence state.
      if (!automatic && route.dockPanelId === 'timeline') {
        const state = appAgentPresenceStore.getState();
        if (
          state.status === 'active' &&
          state.targetSurface === 'timeline' &&
          agentTargetIdentity(state.targets[0]) === agentTargetIdentity(target)
        )
          timelineVisits.set(state, request);
        else timelineVisits.delete(state);
        timelineAnchors.invalidate();
      }
      if (route.dockPanelId === 'inspector' && route.sectionId !== undefined) {
        const tab = route.sectionId;
        setInspectorTabRequest((current) => ({ tab, serial: (current?.serial ?? 0) + 1 }));
      }
      if (target.panelId === 'agent' && target.capability !== undefined) {
        issueAgentPanelCommand('select-capability', target.capability);
      }
      return true;
    },
    [
      activatePanel,
      issueAgentPanelCommand,
      readDestinationContext,
      resolvePanelDestination,
      timelineAnchors,
      timelineVisits,
    ],
  );
  const revealAgentPresenceSurface = useCallback(
    (surface: JoyAgentRunTargetSurface, target?: JoyAgentTarget) => {
      if (surface === 'composer') return;
      const spec = semanticSurfaceSpec(surface);
      // Presence is automatic navigation. It shares Follow's draft, pinned
      // workbench and focus protection instead of bypassing those guards.
      showAgentTarget(
        {
          panelId: spec.panelId,
          sectionId: target?.sectionId ?? spec.featureTool ?? spec.sectionId,
          ...(target?.entity === undefined ? {} : { entity: target.entity }),
        },
        true,
      );
    },
    [showAgentTarget],
  );
  useEffect(() => {
    let timer: number | undefined;
    const resumeFollow = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(
        () => {
          const pending = pendingWorkbenchFollow.current;
          if (pending === undefined) return;
          const current = appAgentPresenceStore.getState();
          const currentTarget =
            current.targets.find((entry) => entry.panelId !== 'agent') ?? current.targets[0];
          if (
            current.status !== 'active' ||
            current.runId !== pending.runId ||
            followedAgentRunIdRef.current !== pending.runId ||
            agentTargetIdentity(currentTarget) !== agentTargetIdentity(pending.target)
          ) {
            pendingWorkbenchFollow.current = undefined;
            return;
          }
          // The same guard handles initial and retried reveals. Wait until the
          // explicit workbench focus handoff has finished before retrying.
          showAgentTarget(pending.target, true);
        },
        Math.max(120, workbenchHandoffUntil.current - performance.now() + 20),
      );
    };
    document.addEventListener('focusin', resumeFollow);
    document.addEventListener('focusout', resumeFollow);
    // Re-evaluate after a new deferral or popup close without a focus transition.
    if (followedAgentRunId === undefined) pendingWorkbenchFollow.current = undefined;
    else if (openPopupId === null && pendingWorkbenchFollow.current !== undefined) resumeFollow();
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener('focusin', resumeFollow);
      document.removeEventListener('focusout', resumeFollow);
    };
  }, [showAgentTarget, openPopupId, followRetryVersion, followedAgentRunId, monitorDraftActive]);
  const runMenuAction = useCallback(
    (id: AppMenuActionId): AppMenuActionResult => {
      const panelId = panelIdFromMenuAction(id);
      if (panelId !== undefined) {
        activatePanel(panelId);
        // Window > Focus <panel> also puts the keyboard inside the panel, so its keys work at once.
        if (id.startsWith('window.panel.')) focusPanelContent(panelId);
        return;
      }
      switch (id) {
        case 'file.projects':
          if (protectMonitorDraftNavigation()) return 'preserve-focus';
          onBackToLibrary();
          break;
        case 'file.projectImport':
          if (protectMonitorDraftNavigation()) return 'preserve-focus';
          if (onImportNativePackage !== undefined) void onImportNativePackage();
          else projectPackageInputRef.current?.click();
          break;
        case 'file.applyCliEditPlan':
          if (protectMonitorDraftNavigation()) return 'preserve-focus';
          if (nativeSave?.pairedTitle !== undefined) {
            void runApplyCliEditPlan({
              importPlan: nativeSave.pairedTitle.importPlan,
              revision: nativeSave.confirmedRevision,
              readDraft: () => readCompleteEditorSessionBundle(session),
              projection: { session, onProjected: bumpProjectRevision },
              setStatus: setEditPlanStatus,
            });
          } else setEditPlanStatus('Edit plan import is unavailable.');
          break;
        case 'file.savedProjectTitle':
          if (protectMonitorDraftNavigation()) return 'preserve-focus';
          if (nativeSave?.pairedTitle !== undefined) setSavedTitleOpen(true);
          else
            setEditPlanStatus(
              'The title action is unavailable for this project. It requires an open, writable Desktop folder.',
            );
          break;
        case 'file.projectExport':
          void exportEditableProject();
          break;
        case 'file.export':
          if (!exporting) setExportDialogOpen(true);
          break;
        case 'edit.undo':
          undo();
          break;
        case 'edit.redo':
          redo();
          break;
        case 'clip.delete':
          runSelectedClipAction('delete');
          break;
        case 'clip.duplicate':
          runSelectedClipAction('duplicate');
          break;
        case 'clip.speed':
          activatePanel('inspector');
          setInspectorTabRequest((current) => ({
            tab: 'speed',
            serial: (current?.serial ?? 0) + 1,
          }));
          break;
        case 'edit.commandPalette':
          openPopup(POPUP_IDS.commandPalette);
          break;
        case 'clip.split':
          runSelectedClipAction('split');
          break;
        case 'clip.copy':
          if (isEditableTarget(document.activeElement)) {
            document.execCommand?.('copy');
            return 'preserve-focus';
          }
          copySelectedClips();
          break;
        case 'clip.cut':
          if (isEditableTarget(document.activeElement)) {
            document.execCommand?.('cut');
            return 'preserve-focus';
          }
          cutSelectedClips();
          break;
        case 'clip.paste': {
          const activeEl = document.activeElement;
          if (isEditableTarget(activeEl)) {
            if (activeEl instanceof HTMLTextAreaElement || activeEl instanceof HTMLInputElement) {
              void navigator.clipboard
                ?.readText?.()
                .then((clipText) => {
                  const start = activeEl.selectionStart ?? activeEl.value.length;
                  const end = activeEl.selectionEnd ?? start;
                  const nextVal =
                    activeEl.value.slice(0, start) + clipText + activeEl.value.slice(end);
                  const proto =
                    activeEl instanceof HTMLTextAreaElement
                      ? window.HTMLTextAreaElement.prototype
                      : window.HTMLInputElement.prototype;
                  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(activeEl, nextVal);
                  activeEl.dispatchEvent(new Event('input', { bubbles: true }));
                  const cursor = start + clipText.length;
                  activeEl.setSelectionRange?.(cursor, cursor);
                })
                .catch(() => {
                  document.execCommand?.('paste');
                });
            } else {
              document.execCommand?.('paste');
            }
            return 'preserve-focus';
          }
          pasteClipsAtPlayhead();
          break;
        }
        case 'snapping.toggle':
          toggleSnapping();
          break;
        case 'agent.open':
          activatePanel('agent');
          break;
        case 'edit.assetLibrarySettings':
          openUnifiedSettings('library-gear');
          break;
        case 'agent.executionMode':
          openUnifiedSettings('agent-execution');
          break;
        case 'agent.localBridges':
          openUnifiedSettings('local-runtimes');
          break;
        case 'agent.settings':
          setAgentSettingsTab('models');
          setAgentSettingsOpen(true);
          break;
        case 'agent.stop':
          {
            const runId = appAgentPresenceStore.getState().runId;
            if (runId !== undefined) {
              activatePanel('agent');
              issueAgentPanelCommand('stop', undefined, runId);
            }
          }
          break;
        case 'agent.showTarget':
          {
            const current = appAgentPresenceStore.getState();
            const target =
              current.targets.find((entry) => entry.panelId !== 'agent') ??
              current.targets[0] ??
              current.terminalTarget;
            if (target !== undefined) showAgentTarget(target);
          }
          break;
        case 'agent.follow':
          toggleFollowAgentTarget();
          break;
        case 'agent.active':
          break;
        case 'view.fullscreen':
          if (isDesktopHost()) {
            void toggleFullscreenDesktopWindow()
              .then(() => isDesktopWindowMaximized())
              .then(setIsMaximized);
          } else if (!document.fullscreenElement) {
            void document.documentElement.requestFullscreen();
          } else {
            void document.exitFullscreen();
          }
          break;
        case 'view.keyboardShortcuts':
          toggleKeyboardShortcuts();
          break;
        case 'window.focusNextPanel':
          return requestPanelFocusCycle(false) ? 'preserve-focus' : undefined;
        case 'window.resetWorkspace':
          resetWorkspace();
          break;
        case 'window.minimize':
          void minimizeDesktopWindow();
          break;
        case 'window.maximize':
          void toggleMaximizeDesktopWindow().then(setIsMaximized);
          break;
        case 'window.close':
          if (protectMonitorDraftNavigation()) return 'preserve-focus';
          void closeDesktopWindow();
          break;
        default:
          break;
      }
    },
    [
      activatePanel,
      bumpProjectRevision,
      focusPanelContent,
      copySelectedClips,
      cutSelectedClips,
      exportEditableProject,
      exporting,
      issueAgentPanelCommand,
      nativeSave,
      onBackToLibrary,
      onImportNativePackage,
      protectMonitorDraftNavigation,
      openPopup,
      openUnifiedSettings,
      pasteClipsAtPlayhead,
      redo,
      runSelectedClipAction,
      session,
      toggleFollowAgentTarget,
      toggleKeyboardShortcuts,
      toggleSnapping,
      requestPanelFocusCycle,
      resetWorkspace,
      undo,
      showAgentTarget,
    ],
  );
  const runPaletteAction = useCallback(
    (id: AppMenuActionId) => {
      if (id === 'window.focusNextPanel') {
        const result = runMenuAction(id);
        closePopup(POPUP_IDS.commandPalette, {
          restoreFocus: result !== 'preserve-focus',
        });
        return;
      }
      closePopup(POPUP_IDS.commandPalette);
      runMenuAction(id);
    },
    [closePopup, runMenuAction],
  );
  const onReady = useCallback(
    (event: DockviewReadyEvent) => {
      dockviewApiRef.current = event.api;
      migrateAllSavedWorkspaces(storage);
      migrateLegacyDockLayout(storage);
      for (const stale of SUPERSEDED_DOCK_LAYOUT_KEYS) {
        storage.removeItem(stale);
      }
      // Drop the legacy single-key after migration copy.
      storage.removeItem(DOCK_LAYOUT_KEY);

      const mode = loadEditorUiPreferences(storage).viewMode;
      const preset = loadEditorUiPreferences(storage).workspacePreset;
      setViewMode(mode);
      setWorkspacePreset(preset);
      workspacePresetRef.current = preset;
      setEnhanceTool(preset === 'enhance' ? 'motion' : 'effects');
      applyDockLayout(event.api, mode, preset);

      const persistDockLayout = () => {
        if (applyingDockLayoutRef.current) return;
        const rail = event.api.getPanel('agent');
        const width = rail?.group.api.width;
        if (width !== undefined && Number.isFinite(width) && width > 0) {
          storage.setItem(
            joyCodeWidthKey(
              viewModeRef.current,
              workspacePresetRef.current,
              isCompactWorkspace(storage, workspacePresetRef.current, viewModeRef.current),
            ),
            String(width),
          );
        }
        persistWorkspacePresetLayout(
          storage,
          workspacePresetRef.current,
          viewModeRef.current,
          event.api.toJSON(),
        );
      };
      for (const disposable of dockviewDisposablesRef.current.splice(0)) disposable.dispose();
      dockviewDisposablesRef.current.push(
        event.api.onDidLayoutChange(persistDockLayout),
        event.api.onDidAddPanel((panel) => {
          if (panel.id === 'agent') setJoyCodeVisible(true);
        }),
        event.api.onDidActivePanelChange((panel) => {
          if (panel === undefined) return;
          if (panel.id === 'timeline') {
            setActiveTimelineCompositionId(session.timelineProject.rootCompositionId, []);
            return;
          }
          if (isCompoundTimelinePanelId(panel.id)) {
            const tab = openCompoundTabsRef.current.find((entry) => entry.panelId === panel.id);
            if (tab !== undefined) {
              setActiveTimelineCompositionId(tab.compositionId, tab.instancePath);
            }
          }
        }),
        event.api.onDidRemovePanel((panel) => {
          if (isCompoundTimelinePanelId(panel.id)) {
            const remaining = openCompoundTabsRef.current.filter(
              (entry) => entry.panelId !== panel.id,
            );
            openCompoundTabsRef.current = remaining;
            setOpenCompoundTabs(remaining);
            setActiveTimelineCompositionId(session.timelineProject.rootCompositionId, []);
            return;
          }
          if (panel.id !== 'agent' || applyingDockLayoutRef.current) return;
          setJoyCodeVisible(false);
          const launcher = joyCodeLauncherRef.current?.isConnected
            ? joyCodeLauncherRef.current
            : joyCodeToggleRef.current;
          requestAnimationFrame(() => {
            if (
              launcher?.isConnected &&
              (document.activeElement === document.body || document.activeElement === null)
            ) {
              launcher.focus();
            }
          });
        }),
      );
    },
    [
      applyDockLayout,
      session.timelineProject.rootCompositionId,
      setActiveTimelineCompositionId,
      storage,
    ],
  );
  useEffect(
    () => () => {
      for (const disposable of dockviewDisposablesRef.current.splice(0)) disposable.dispose();
      dockviewApiRef.current = null;
    },
    [],
  );

  function Panel({ api }: IDockviewPanelProps) {
    return (
      <PanelIdentityContext.Provider value={api.id as PanelId}>
        <PanelContent api={api} />
      </PanelIdentityContext.Provider>
    );
  }

  function PanelContent({ api }: Pick<IDockviewPanelProps, 'api'>) {
    const agentPreviewState = useAgentPreviewSnapshot();
    const agentPreviewSurfaceVisible = useOwnerVisibleDockviewPanel(api);
    const context = useContext(EditorPanelContext);
    const cachedPanelRenderRef = useRef<{
      readonly deps: readonly unknown[] | undefined;
      readonly visible: boolean;
      readonly node: ReactNode;
    } | null>(null);
    // Dockview can mount a cached panel one frame before its provider is
    // attached (notably during StrictMode/HMR and layout restoration). Keep
    // that transient state inside the panel instead of tripping the global
    // error boundary and logging a false application error.
    if (context === undefined)
      return (
        <article className="joy-panel-root" aria-label={panelLabel(api.id)}>
          <p className="empty-hint">Loading panel…</p>
        </article>
      );
    const createHub = api.id === 'media';
    const enhanceHub = api.id === 'effects';
    const effectivePanelId = createHub
      ? context.createTool
      : enhanceHub
        ? context.enhanceTool
        : api.id;
    const isStaticOnScrubAndZoom =
      effectivePanelId === 'media' ||
      effectivePanelId === 'templates' ||
      effectivePanelId === 'generate' ||
      effectivePanelId === 'effects' ||
      (enhanceHub &&
        (effectivePanelId === 'filters' ||
          effectivePanelId === 'adjust' ||
          effectivePanelId === 'color' ||
          effectivePanelId === 'audio')) ||
      effectivePanelId === 'looks' ||
      api.id === 'jobs' ||
      api.id === 'plugins' ||
      api.id === 'history' ||
      api.id === 'scene3d';
    const isTimelineOrFlowPanel =
      api.id === 'timeline' || api.id === 'flow' || isCompoundTimelinePanelId(api.id);
    const isStaticOnZoomOnly =
      api.id !== 'agent' && !isStaticOnScrubAndZoom && !isTimelineOrFlowPanel;
    const baseStaticDeps = [
      api.id,
      effectivePanelId,
      createHub,
      enhanceHub,
      agentPreviewSurfaceVisible,
      agentPreviewState,
      context.storage,
      context.session,
      context.session.projectRevisionId,
      context.session.historyCursorSequence,
      context.timelineProject,
      context.visualProject,
      context.controlPlaneProject,
      context.controlPlaneReady,
      context.loadProjectAssetBlob,
      context.getProjectWaveformWitness,
      context.folderBoundForTimeline,
      context.confirmedSavedRevision,
      context.missingMediaTick,
      context.pluginRevision,
      context.pluginHost,
      context.state.selectedIds,
      context.state.playing,
      context.createTool,
      context.enhanceTool,
      context.audioState,
      context.droppedImportProgress,
      context.missingAssetIds,
      context.confirmedMissingAssetIds,
      context.agentPolicy,
      context.catalogImageAssets,
      context.missingReviewRequested,
      context.missingReviewTargetAssetId,
      context.joyAgentRunProjectId,
      context.joyCodeAttachmentOwner,
      context.joyCodeAttachmentChips,
      context.historyEntries,
      context.canUndo,
      context.canRedo,
      context.activeTimelineCompositionId,
      context.activeTimelineInstancePath,
      context.timelineTrackFlags,
    ];
    const panelMemoDeps =
      api.id === 'agent'
        ? [
            ...baseStaticDeps,
            context.pausedPlayheadUs,
            context.agentContext,
            context.agentPanelCommand,
            context.creativeBriefOptedIn,
            context.joyAgentRunController,
            context.nativeApprovalRequired,
            context.activeAgentRoute,
          ]
        : isStaticOnScrubAndZoom
          ? baseStaticDeps
          : isStaticOnZoomOnly
            ? [
                ...baseStaticDeps,
                context.state.playheadUs,
                context.transientVisualPreview,
                context.monitorTextDraft,
                context.previewVideoFrame,
                context.previewVideoFrames,
                context.clipFrameTick,
                context.playback,
                context.monitorTransport,
                context.agentContext,
                context.agentPolicy,
                context.agentPanelCommand,
                context.creativeBriefOptedIn,
                context.joyAgentRunController,
                context.nativeApprovalRequired,
                context.activeAgentRoute,
                context.inspectorTabRequest,
                context.animationGraphFocus,
                context.stickerTick,
                context.wordTrimError,
                context.transcriptionError,
                context.proxyPlayback,
                context.editTool,
              ]
            : undefined;
    // Freeze hidden Dockview tabs ONLY after rendering the true -> false hide
    // transition once so panels (e.g. Scene3DPanel, MonitorPanel) run hide effects
    // cleanly before staying idle during 60Hz playback.
    if (
      !agentPreviewSurfaceVisible &&
      cachedPanelRenderRef.current !== null &&
      !cachedPanelRenderRef.current.visible
    ) {
      return cachedPanelRenderRef.current.node;
    }
    if (
      panelMemoDeps !== undefined &&
      cachedPanelRenderRef.current !== null &&
      cachedPanelRenderRef.current.deps !== undefined &&
      cachedPanelRenderRef.current.deps.length === panelMemoDeps.length &&
      panelMemoDeps.every((dep, idx) => Object.is(dep, cachedPanelRenderRef.current!.deps![idx]))
    ) {
      return cachedPanelRenderRef.current.node;
    }
    const renderedPanelNode = renderDockPanelBody(
      api,
      context,
      agentPreviewState,
      agentPreviewSurfaceVisible,
      createHub,
      enhanceHub,
      effectivePanelId,
    );
    if (panelMemoDeps !== undefined || !agentPreviewSurfaceVisible) {
      cachedPanelRenderRef.current = {
        deps: panelMemoDeps,
        visible: agentPreviewSurfaceVisible,
        node: renderedPanelNode,
      };
    } else {
      cachedPanelRenderRef.current = null;
    }
    return renderedPanelNode;
  }

  function renderDockPanelBody(
    api: Pick<IDockviewPanelProps, 'api'>['api'],
    context: EditorPanelContextValue,
    agentPreviewState: ReturnType<typeof useAgentPreviewSnapshot>,
    agentPreviewSurfaceVisible: boolean,
    createHub: boolean,
    enhanceHub: boolean,
    effectivePanelId: string,
  ): ReactNode {
    const withFeatureHub = (content: ReactNode): ReactNode => {
      if (createHub)
        return (
          <FeatureHub
            hub="create"
            canonicalCreate
            activeTool={normalizeCreateToolId(context.createTool)}
            onToolChange={context.onCreateToolChange}
          >
            {content}
          </FeatureHub>
        );
      if (enhanceHub)
        return (
          <FeatureHub
            hub="enhance"
            canonicalEnhance
            activeTool={normalizeEnhanceToolId(context.enhanceTool)}
            onToolChange={context.onEnhanceToolChange}
          >
            {content}
          </FeatureHub>
        );
      return content;
    };
    const { state, visualProject, controlPlaneProject, updateVisualProperty } = context;
    const desktopGenerationHost =
      api.id === 'agent' && isDesktopHost()
        ? createDesktopGenerationHost({
            projectId: controlPlaneProject.controlPlaneProjectId,
            projectTitle: controlPlaneProject.title,
            session: context.session,
            audioState: audioStateRef.current,
            client: mediaControlPlaneClient,
            getPlayheadUs: () => stateRef.current.playheadUs,
            onAudioState: context.setAudioState,
            originalAssetCache: originalAssetCachePromise,
          })
        : undefined;
    const desktopStockHost =
      api.id === 'agent' && isDesktopHost() && hasDesktopStockBridge()
        ? (assets: Map<string, VerifiedStockAsset>) =>
            createDesktopStockHost({
              onLibraryChanged: notifyAssetLibraryChanged,
              placement: { controller: libraryPlacementController, assets },
            })
        : undefined;
    const previewVisualProject =
      agentPreviewState.document?.baseRevision === context.session.projectRevisionId
        ? agentPreviewState.document.preview
        : visualProject;
    const activeTimelineView =
      timelineCompositionView(
        context.timelineProject,
        context.activeTimelineCompositionId,
        context.activeTimelineInstancePath,
      ) ??
      timelineCompositionView(context.timelineProject, context.timelineProject.rootCompositionId);
    if (activeTimelineView === undefined)
      throw new Error('timeline root composition is unavailable');
    const activeTimelinePlayheadUs = timelineViewLocalTime(activeTimelineView, state.playheadUs);
    const importOrigin = {
      epoch: importOwnerRef.current.epoch,
      destination: {
        compositionId: activeTimelineView.composition.id,
        instancePath: [...activeTimelineView.instancePath],
      },
      preset: workspacePresetRef.current,
      mode: viewModeRef.current,
    };
    const beginScopedImport = (
      controller: AbortController,
      placeInTimeline: boolean,
      allowLegacy: boolean,
    ): ImportOwnerScope => {
      const bridgeAtStart = window.joyDesktop;
      const isOrigin = () =>
        importOwnerIsCurrent() &&
        window.joyDesktop === bridgeAtStart &&
        importOrigin.epoch === importOwnerRef.current.epoch &&
        importOrigin.preset === workspacePresetRef.current &&
        importOrigin.mode === viewModeRef.current &&
        (!placeInTimeline ||
          (sameImportDestination(importOrigin.destination, activeImportDestinationRef.current) &&
            timelineCompositionView(
              session.timelineProject,
              importOrigin.destination.compositionId,
              importOrigin.destination.instancePath,
            ) !== undefined));
      if (!isOrigin()) throw new Error('The import destination is no longer current.');
      const previousController = droppedImportControllerRef.current;
      droppedImportControllerRef.current = controller;
      if (previousController !== null) {
        importProgressCoordinator.endFileImport(previousController);
        previousController.abort();
      }
      const canNotify = () =>
        importOwnerIsCurrent() && droppedImportControllerRef.current === controller;
      const current = () => canNotify() && !controller.signal.aborted && isOrigin();
      const folderTarget = isDesktopHost()
        ? {
            projectId,
            stillCurrent: current,
            signal: controller.signal,
            // Only a known legacy editor can ask the reviewed drop adapter to
            // re-inspect unbound immediately before each legacy ticket.
            ...(allowLegacy && !nativeApprovalPanelPropsRef.current.nativeApprovalRequired
              ? { allowUnboundLegacy: true }
              : {}),
          }
        : undefined;
      return {
        controller,
        destination: importOrigin.destination,
        current,
        canNotify,
        ...(folderTarget === undefined ? {} : { folderTarget }),
      };
    };
    const currentImportComposition = (scope: ImportOwnerScope) => {
      if (!scope.current())
        throw new Error('The import destination changed; no media was attached.');
      const view = timelineCompositionView(
        session.timelineProject,
        scope.destination.compositionId,
        scope.destination.instancePath,
      );
      if (view === undefined) throw new Error('The original timeline instance is unavailable.');
      return view.composition;
    };
    const assertImportAttachment = (
      scope: ImportOwnerScope,
      asset: BrowserAsset,
      warning = false,
    ) => {
      if (scope.folderTarget !== undefined)
        assertFolderImportAttachable(scope.folderTarget, asset.id, warning);
      else if (!scope.current())
        throw new Error('The import destination changed; no media was attached.');
    };
    const finishImportProgress = (scope: ImportOwnerScope) => {
      // Clearing an owned progress banner is local UI cleanup, not a writer-authorized action.
      if (!importOwnerRef.current.active || droppedImportControllerRef.current !== scope.controller)
        return;
      droppedImportControllerRef.current = null;
      importProgressCoordinator.endFileImport(scope.controller);
    };
    const showImportProgress = (scope: ImportOwnerScope, fileName: string, total: number) => {
      if (scope.current())
        importProgressCoordinator.startFileImport(scope.controller, fileName, total);
    };
    const updateImportProgress = (
      scope: ImportOwnerScope,
      progress: { ratio: number; fileName?: string; current?: number; total?: number },
      fileName: string,
      total: number,
      index = 1,
    ) => {
      if (!scope.current() || droppedImportControllerRef.current !== scope.controller) return;
      importProgressCoordinator.updateFileImport(
        scope.controller,
        progress,
        fileName,
        total,
        index,
      );
    };
    const setActiveTimelineComposition = (
      compositionId: string,
      instancePath: readonly string[],
    ) => {
      const nextView = timelineCompositionView(
        context.timelineProject,
        compositionId,
        instancePath,
      );
      if (nextView === undefined) return;
      context.onActiveTimelineCompositionChange(compositionId, instancePath);
      if (
        !timelineViewContainsNavigationTime(nextView, state.playheadUs) &&
        nextView.playableRootStartUs < nextView.playableRootEndUs
      ) {
        context.seek(nextView.playableRootStartUs, []);
      }
    };
    const projectWithImportedAsset = (
      project: typeof context.visualProject,
      asset: {
        readonly id: string;
        readonly kind: 'video' | 'audio' | 'image';
        readonly displayName: string;
        readonly sha256?: string;
        readonly bytes?: number;
        readonly descriptor?: {
          readonly mimeType?: string;
          readonly durationUs?: number;
          readonly width?: number;
          readonly height?: number;
          readonly animation?: AnimationDescriptorV1;
        };
        readonly generationProvenance?: AssetRecordV1['generationProvenance'];
      },
    ) => ({
      ...project,
      assets: {
        ...project.assets,
        [asset.id]: {
          ...project.assets[asset.id],
          id: asset.id,
          kind: asset.kind,
          displayName: asset.displayName,
          ...(asset.sha256 === undefined ? {} : { sha256: asset.sha256 }),
          ...(asset.bytes === undefined ? {} : { bytes: asset.bytes }),
          ...(asset.descriptor === undefined
            ? {}
            : {
                descriptor: {
                  mimeType: asset.descriptor.mimeType ?? 'application/octet-stream',
                  ...(asset.descriptor.durationUs === undefined
                    ? {}
                    : { durationUs: asset.descriptor.durationUs }),
                  ...(asset.descriptor.width === undefined
                    ? {}
                    : { width: asset.descriptor.width }),
                  ...(asset.descriptor.height === undefined
                    ? {}
                    : { height: asset.descriptor.height }),
                  ...(asset.descriptor.animation === undefined
                    ? {}
                    : { animation: asset.descriptor.animation }),
                },
              }),
          ...(asset.generationProvenance === undefined
            ? {}
            : { generationProvenance: asset.generationProvenance }),
        },
      },
    });
    const applyMaskWorkerResult = async (
      job: BrowserJob,
      target: MaskTarget,
      current: () => MaskSettings | undefined,
    ): Promise<string | undefined> => {
      if (job.state !== 'completed' || job.derivative === undefined)
        throw new Error('Mask result is not complete.');
      return importMaskResult({
        current: () => (importOwnerIsCurrent() ? current() : undefined),
        derivative: async () => {
          const derivatives = await mediaControlPlaneClient.derivatives(
            controlPlaneProject.controlPlaneProjectId,
            target.assetId,
          );
          const derivative =
            derivatives.find(
              (candidate) => candidate.id === job.id || candidate.id === `derivative-${job.id}`,
            ) ??
            [...derivatives]
              .filter((candidate) => candidate.kind === 'mask')
              .sort((left, right) => right.verifiedAt - left.verifiedAt)[0];
          if (derivative === undefined) throw new Error('Verified mask derivative is unavailable.');
          return derivative;
        },
        bytes: (derivative) =>
          mediaControlPlaneClient.derivativeBytes(
            controlPlaneProject.controlPlaneProjectId,
            target.assetId,
            derivative.id,
          ),
        import: async (derivative, blob) => {
          const extension = derivative.descriptor.mimeType === 'video/webm' ? 'webm' : 'png';
          const file = new File([blob], `JOY Mask ${job.id.slice(-32)}.${extension}`, {
            type: derivative.descriptor.mimeType,
          });
          return importMediaFile({
            projectId: controlPlaneProject.controlPlaneProjectId,
            projectTitle: controlPlaneProject.title,
            file,
            client: mediaControlPlaneClient,
            originalAssetCache: originalAssetCachePromise,
          });
        },
        attach: (imported, settings) => {
          let next = projectWithImportedAsset(context.session.visualProject, imported);
          next = writeMaskSettings(next, target.targetId, {
            ...settings,
            lastJob: {
              id: job.id,
              state: 'completed',
              progress: 100,
              resultAssetId: imported.id,
            },
          });
          if (target.kind === 'image') {
            if (target.objectId === undefined) throw new Error('Image mask target is unavailable.');
            next = writeImageMatte(next, target.objectId, imported.id);
          } else {
            if (target.clipId === undefined) throw new Error('Video mask target is unavailable.');
            next = writeVideoMaskSource(next, target.clipId, imported.id);
          }
          context.replaceVisualProject(next);
          context.showToast(
            target.kind === 'image'
              ? 'Mask applied to the selected image.'
              : 'Tracked alpha result linked to the selected video.',
            'success',
          );
          return imported.id;
        },
      });
    };
    const applyUpscaleWorkerResult = async (
      job: BrowserJob,
      target: UpscaleTarget,
      settings: UpscaleSettings,
    ): Promise<string> => {
      if (job.state !== 'completed' || job.derivative === undefined)
        throw new Error('Upscale result is not complete.');
      const derivatives = await mediaControlPlaneClient.derivatives(
        controlPlaneProject.controlPlaneProjectId,
        target.assetId,
      );
      const derivative =
        derivatives.find((candidate) => candidate.id === `derivative-${job.id}`) ??
        [...derivatives]
          .filter((candidate) => candidate.kind === 'upscale')
          .sort((left, right) => right.verifiedAt - left.verifiedAt)[0];
      if (derivative === undefined) throw new Error('Verified upscale derivative is unavailable.');
      const blob = await mediaControlPlaneClient.derivativeBytes(
        controlPlaneProject.controlPlaneProjectId,
        target.assetId,
        derivative.id,
      );
      const mimeType = derivative.descriptor.mimeType;
      const extension =
        mimeType === 'video/mp4'
          ? 'mp4'
          : mimeType === 'video/webm'
            ? 'webm'
            : mimeType === 'image/jpeg'
              ? 'jpg'
              : 'png';
      const file = new File([blob], `JOY Upscale ${job.id.slice(-32)}.${extension}`, {
        type: mimeType,
      });
      const expectedRevision = context.session.historyCursorSequence;
      const imported = await importMediaFile({
        projectId: controlPlaneProject.controlPlaneProjectId,
        projectTitle: controlPlaneProject.title,
        file,
        client: mediaControlPlaneClient,
        originalAssetCache: originalAssetCachePromise,
      });
      if (context.session.historyCursorSequence !== expectedRevision)
        throw new Error('The project changed while the upscale result was being prepared.');
      const next = writeUpscaleSettings(
        projectWithImportedAsset(context.session.visualProject, imported),
        target.targetId,
        {
          ...settings,
          lastJob: { id: job.id, state: 'completed', progress: 100, resultAssetId: imported.id },
        },
      );
      context.replaceVisualProject(next);
      context.showToast('Upscale result imported to Project Assets.', 'success');
      return imported.id;
    };
    const addAssetToTimeline = (asset: {
      readonly assetId: string;
      readonly kind: 'video' | 'audio' | 'image';
      readonly displayName: string;
      readonly sha256: string;
      readonly bytes: number;
      readonly descriptor: {
        readonly mimeType: string;
        readonly durationUs?: number;
        readonly width?: number;
        readonly height?: number;
        readonly animation?: AnimationDescriptorV1;
      };
    }) => {
      const liveTimeline = session.timelineProject;
      const liveDestination = activeImportDestinationRef.current;
      const targetView =
        timelineCompositionView(
          liveTimeline,
          liveDestination.compositionId,
          liveDestination.instancePath,
        ) ??
        timelineCompositionView(
          liveTimeline,
          context.activeTimelineCompositionId,
          context.activeTimelineInstancePath,
        ) ??
        timelineCompositionView(liveTimeline, liveTimeline.rootCompositionId);
      const composition = targetView?.composition;
      if (targetView === undefined || composition === undefined) {
        throw new Error(
          'The active timeline composition is unavailable. Refresh the project and retry.',
        );
      }
      const clipId = `${asset.kind === 'audio' ? 'voice' : 'clip'}-${asset.assetId}-${crypto.randomUUID()}`;
      // The shared media placement writes the clip into the timeline, the project's own composition (the
      // Monitor and the export read the clip's time range from there) and the media binding as one Undo step.
      // The playhead comes from the live ref converted into the active composition view's local time.
      const playheadUs = timelineViewLocalTime(targetView, stateRef.current.playheadUs);
      const locked = new Set(
        composition.tracks
          .filter(
            (track) =>
              track.locked === true ||
              latestImportPlacementRef.current.timelineTrackFlags.find(
                (flag) => flag.id === track.id,
              )?.locked === true,
          )
          .map((track) => track.id),
      );
      const transaction = buildTimelineMediaImportTransaction(
        composition,
        [{ id: asset.assetId, ...asset }],
        playheadUs,
        locked,
        () => clipId,
        { mode: 'first-free', startUs: playheadUs },
      );
      latestImportPlacementRef.current.dispatchMediaPlacement(
        [
          {
            asset: {
              id: asset.assetId,
              kind: asset.kind,
              displayName: asset.displayName,
              sha256: asset.sha256,
              bytes: asset.bytes,
              descriptor: asset.descriptor,
            },
            clipId,
            frame: { width: composition.width, height: composition.height },
          },
        ],
        transaction,
      );
    };
    const selectedTimelineEntry = state.selectedIds
      .map((clipId) =>
        Object.values(context.timelineProject.compositions)
          .flatMap((composition) =>
            composition.tracks.map((track) => ({
              composition,
              track,
              clip: track.clips.find((candidate) => candidate.id === clipId),
            })),
          )
          .find((entry) => entry.clip !== undefined),
      )
      .find((entry) => entry !== undefined);
    const selectedTimelineVideo =
      selectedTimelineEntry?.clip?.kind === 'video'
        ? { ...selectedTimelineEntry, clip: selectedTimelineEntry.clip }
        : undefined;
    const timelineElementKinds = readTimelineElementKindMap(visualProject);
    const selectedElementKind =
      selectedTimelineEntry?.clip === undefined
        ? undefined
        : timelineElementKindForClip(selectedTimelineEntry.clip, timelineElementKinds);
    const treatmentTarget =
      selectedTimelineEntry?.clip !== undefined &&
      selectedElementKind !== undefined &&
      isAdjustmentTargetKind(selectedElementKind)
        ? selectedTimelineEntry
        : undefined;
    const changeSelectedClipSpeed = (change: InspectorSpeedChange, label: string) => {
      if (selectedTimelineVideo === undefined) return;
      const { composition, track, clip } = selectedTimelineVideo;
      try {
        if (change.restoreConstant) {
          pendingCurve.current?.abort();
          context.dispatchTimeline(restoreInspectorConstant(composition.id, track.id, clip));
          return;
        }
        if (change.placement) {
          context.editSpeedCurve?.(track.id, clip, change.placement);
          return;
        }
        if (Object.hasOwn(change, 'timeRemap')) {
          context.dispatchTimeline({
            label,
            commands: [
              {
                type: 'timeline.setTimeRemap',
                payload: {
                  compositionId: composition.id,
                  trackId: track.id,
                  clipId: clip.id,
                  ...(change.timeRemap === undefined ? {} : { timeRemap: change.timeRemap }),
                },
              },
            ],
          });
          context.showToast(label, 'success');
          return;
        }
        const requestedDurationUs = (change as { readonly durationUs?: number | undefined })
          .durationUs;
        if (
          requestedDurationUs !== undefined &&
          Number.isFinite(requestedDurationUs) &&
          requestedDurationUs > 0
        ) {
          const newEndUs = Math.max(
            clip.startUs + 1,
            Math.round(clip.startUs + requestedDurationUs),
          );
          if (newEndUs === clip.startUs + clip.durationUs) return;
          context.dispatchTimeline({
            label,
            commands: [
              {
                type: 'timeline.trimClipEnd',
                payload: {
                  compositionId: composition.id,
                  trackId: track.id,
                  clipId: clip.id,
                  newEndUs,
                },
              },
            ],
          });
          context.showToast(label, 'success');
          return;
        }

        if (change.rate === undefined) return;
        const requestedRate = Math.abs(change.rate);
        const currentRate = normalizePlaybackRate(clip.playbackRate);
        const requestedReverse = change.rate < 0;
        if (
          composition.id !== context.timelineProject.rootCompositionId &&
          requestedRate !== currentRate
        ) {
          context.showToast(
            'Constant speed changes are unavailable inside a merged timeline because its parent timing is fixed.',
            'info',
          );
          return;
        }
        const commands: CommandTransaction['commands'][number][] = [];
        if (requestedReverse !== (clip.reversed === true)) {
          commands.push({
            type: 'timeline.toggleClipReverse',
            payload: { compositionId: composition.id, trackId: track.id, clipId: clip.id },
          });
        }
        if (requestedRate !== currentRate) {
          commands.push({
            type: 'timeline.setClipRate',
            payload: {
              compositionId: composition.id,
              trackId: track.id,
              clipId: clip.id,
              playbackRate: requestedRate,
              preserveSourceRange: currentRate !== 0,
            },
          });
        }
        if (commands.length === 0) return;
        context.dispatchTimeline({ label, commands });
        context.showToast(
          requestedReverse !== (clip.reversed === true)
            ? `${label}. Program Monitor reverse preview is silent; export reverses audio.`
            : label,
          'success',
        );
      } catch (reason) {
        context.showToast(
          `Could not change clip speed: ${reason instanceof Error ? reason.message : String(reason)}`,
          'error',
        );
      }
    };
    if (api.id === 'inspector') {
      const curveTarget = selectedTimelineVideo?.clip;
      const curveAsset =
        curveTarget &&
        context.editSpeedCurve &&
        state.selectedIds.length === 1 &&
        selectedTimelineVideo.composition.id === context.timelineProject.rootCompositionId &&
        !selectedTimelineVideo.track.locked &&
        !context.timelineTrackFlags.some(
          (flag) => flag.id === selectedTimelineVideo.track.id && flag.locked,
        ) &&
        !context.timelineProject.linkGroups?.some((group) =>
          group.clipIds.includes(curveTarget.id),
        ) &&
        !visualProject.transitions?.some(
          (t) => t.leftClipId === curveTarget.id || t.rightClipId === curveTarget.id,
        ) &&
        !readVideoMaskSourceMap(visualProject)[curveTarget.id] &&
        !context.missingAssetIds.has(curveTarget.assetId) &&
        context.audioState.clips[curveTarget.id]?.sourceAssetId === undefined
          ? visualProject.assets[curveTarget.assetId]
          : undefined;
      const objectId = resolveObjectIdForSelection(visualProject, state.selectedIds);
      const object =
        selectedElementKind === 'audio' || objectId === undefined
          ? undefined
          : previewVisualProject.visualObjects[objectId];
      const selectedMaskAsset =
        selectedTimelineEntry?.clip?.kind === 'video'
          ? visualProject.assets[selectedTimelineEntry.clip.assetId]
          : undefined;
      const selectedTimelineObjectId =
        selectedTimelineEntry?.clip === undefined
          ? undefined
          : resolveObjectIdForSelection(visualProject, [selectedTimelineEntry.clip.id]);
      const selectedObjectAsset =
        object?.assetId === undefined ? undefined : visualProject.assets[object.assetId];
      const selectedClipMediaKind =
        selectedTimelineEntry?.clip === undefined
          ? undefined
          : readClipMediaKindMap(visualProject)[selectedTimelineEntry.clip.id];
      const selectedImageAssetId =
        selectedMaskAsset?.kind === 'image' && selectedTimelineEntry?.clip?.kind === 'video'
          ? selectedTimelineEntry?.clip?.assetId
          : selectedObjectAsset?.kind === 'image'
            ? object?.assetId
            : selectedClipMediaKind === 'image' && selectedTimelineEntry?.clip?.kind === 'video'
              ? selectedTimelineEntry.clip.assetId
              : undefined;
      const maskTarget: MaskTarget | undefined =
        object?.kind === 'image' && object.assetId !== undefined
          ? {
              targetId: object.id,
              objectId: object.id,
              assetId: object.assetId,
              kind: 'image',
              ...(selectedTimelineEntry?.clip === undefined
                ? {}
                : { clipId: selectedTimelineEntry.clip.id }),
            }
          : selectedTimelineEntry?.clip?.kind === 'video' && selectedImageAssetId !== undefined
            ? {
                targetId: selectedTimelineObjectId ?? selectedTimelineEntry.clip.id,
                ...(selectedTimelineObjectId === undefined
                  ? {}
                  : { objectId: selectedTimelineObjectId }),
                clipId: selectedTimelineEntry.clip.id,
                assetId: selectedImageAssetId,
                kind: 'image',
              }
            : selectedTimelineEntry?.clip?.kind === 'video' && selectedMaskAsset?.kind === 'video'
              ? {
                  targetId: selectedTimelineEntry.clip.id,
                  clipId: selectedTimelineEntry.clip.id,
                  assetId: selectedTimelineEntry.clip.assetId,
                  kind: 'video',
                  durationUs: selectedTimelineEntry.clip.durationUs,
                  playheadUs: state.playheadUs,
                }
              : undefined;
      const upscaleTarget: UpscaleTarget | undefined =
        object?.kind === 'image' && object.assetId !== undefined
          ? { targetId: object.id, objectId: object.id, assetId: object.assetId, kind: 'image' }
          : selectedTimelineEntry?.clip?.kind === 'video' && selectedImageAssetId !== undefined
            ? {
                targetId: selectedTimelineObjectId ?? object?.id ?? selectedTimelineEntry.clip.id,
                ...(selectedTimelineObjectId === undefined && object?.id === undefined
                  ? {}
                  : { objectId: selectedTimelineObjectId ?? object!.id }),
                clipId: selectedTimelineEntry.clip.id,
                assetId: selectedImageAssetId,
                kind: 'image',
              }
            : selectedTimelineEntry?.clip?.kind === 'video' && selectedMaskAsset?.kind === 'video'
              ? {
                  targetId: selectedTimelineEntry.clip.id,
                  clipId: selectedTimelineEntry.clip.id,
                  assetId: selectedTimelineEntry.clip.assetId,
                  kind: 'video',
                  durationUs: selectedTimelineEntry.clip.durationUs,
                  playheadUs: state.playheadUs,
                }
              : undefined;
      const rootComposition =
        context.timelineProject.compositions[context.timelineProject.rootCompositionId];
      const adjustmentTargets =
        rootComposition?.tracks.flatMap((track) =>
          track.clips.flatMap((clip) => {
            const kind = timelineElementKindForClip(clip, timelineElementKinds);
            if (!isAdjustmentTargetKind(kind)) return [];
            const asset = clip.kind === 'video' ? visualProject.assets[clip.assetId] : undefined;
            const targetObjectId = resolveObjectIdForSelection(visualProject, [clip.id]);
            const targetObject =
              targetObjectId === undefined
                ? undefined
                : visualProject.visualObjects[targetObjectId];
            return [
              {
                clipId: clip.id,
                label: clipNameWithoutExtension(asset?.displayName ?? '') || 'Clip',
                kind:
                  kind === 'overlay' || asset?.kind === 'image' || targetObject?.kind === 'image'
                    ? ('picture' as const)
                    : ('video' as const),
              },
            ];
          }),
        ) ?? [];
      const adjustmentTargetId =
        objectId === undefined ? undefined : readEffectLayerTargetMap(visualProject)[objectId];
      const sourceClip = selectedTimelineVideo?.clip;
      const original = sourceClip && visualProject.assets[sourceClip.assetId];
      const waveformWitness = sourceClip && context.getProjectWaveformWitness?.(sourceClip.assetId);
      const waveformSourceTime =
        sourceClip && selectedTimelineVideo
          ? savedWaveformSourceTime(
              sourceClip,
              selectedTimelineVideo.composition.id,
              activeTimelineView,
              state.playheadUs,
              state.playing,
            )
          : undefined;
      return (
        <InspectorPanel
          savedAudioWaveform={
            sourceClip &&
            sourceClip.id === state.selectedIds[0] &&
            original?.kind === 'audio' &&
            waveformWitness ? (
              <div aria-label="Saved audio source" role="group">
                <span>Source waveform</span>
                <div style={{ height: 48 }}>
                  <ProjectWaveform
                    projectId={waveformWitness.source.projectId}
                    projectAssetId={sourceClip.assetId}
                    revision={waveformWitness.source.revision}
                    expectedHash={waveformWitness.expectedHash}
                    expectedBytes={waveformWitness.expectedBytes}
                    cacheScope={context.session.timelineMediaCacheScope}
                    readOriginal={(signal) =>
                      loadTimelineAssetBlob(
                        context.session.timelineMediaCacheScope,
                        sourceClip.assetId,
                        context.loadProjectAssetBlob,
                        signal,
                      )
                    }
                    playing={waveformSourceTime !== undefined}
                    sourceTimeUs={waveformSourceTime}
                  />
                </div>
              </div>
            ) : null
          }
          compositionTiming={
            <CompositionFrameRate
              rate={activeTimelineView.composition.frameRate}
              onChange={(rate) => {
                try {
                  if (
                    applyCompositionFrameRate(
                      context.session,
                      activeTimelineView.composition.id,
                      rate,
                    )
                  )
                    context.bumpProjectRevision();
                } catch (reason) {
                  context.showToast(
                    reason instanceof Error ? reason.message : 'Could not change frame rate',
                    'error',
                  );
                }
              }}
            />
          }
          object={object}
          onMakeSampleTitleEditable={
            state.selectedIds.length === 1 &&
            state.selectedIds[0] !== undefined &&
            planSeedSceneClip(visualProject, context.timelineProject, state.selectedIds[0]) !==
              undefined
              ? () => context.makeSeedTitleEditable(state.selectedIds[0]!)
              : undefined
          }
          tabRequest={context.inspectorTabRequest}
          onTabRequestApplied={context.onInspectorTabRequestApplied}
          {...(state.selectedIds[0] !== undefined ? { selectedClipId: state.selectedIds[0] } : {})}
          selectedKind={
            selectedElementKind === undefined
              ? object?.kind
              : selectedElementKind.charAt(0).toUpperCase() + selectedElementKind.slice(1)
          }
          selectedName={
            selectedTimelineEntry?.clip === undefined
              ? undefined
              : inspectorClipTitle({
                  assetName:
                    selectedTimelineEntry.clip.kind === 'video'
                      ? visualProject.assets[selectedTimelineEntry.clip.assetId]?.displayName
                      : undefined,
                  object,
                  kindLabel:
                    selectedElementKind === undefined
                      ? undefined
                      : selectedElementKind.charAt(0).toUpperCase() + selectedElementKind.slice(1),
                })
          }
          selectedTrackName={
            selectedTimelineEntry === undefined
              ? undefined
              : professionalTrackLabel(
                  selectedTimelineEntry.composition.tracks,
                  selectedTimelineEntry.track.id,
                  timelineElementKinds,
                )
          }
          selectedSourceMissing={
            selectedTimelineVideo !== undefined &&
            context.missingAssetIds.has(selectedTimelineVideo.clip.assetId)
          }
          onRelinkSelectedSource={() => {
            setMissingReviewTargetAssetId(selectedTimelineVideo?.clip.assetId);
            setMissingReviewRequested(true);
            context.activatePanel('media');
          }}
          selectedSourceDurationUs={
            selectedTimelineEntry?.clip?.kind === 'video'
              ? visualProject.assets[selectedTimelineEntry.clip.assetId]?.descriptor?.durationUs
              : undefined
          }
          selectedTimelineDurationUs={selectedTimelineEntry?.clip?.durationUs}
          {...(selectedTimelineVideo === undefined
            ? {}
            : {
                clipSpeed: {
                  rate:
                    (selectedTimelineVideo.clip.reversed === true ? -1 : 1) *
                    normalizePlaybackRate(selectedTimelineVideo.clip.playbackRate),
                  supportsReverse:
                    normalizePlaybackRate(selectedTimelineVideo.clip.playbackRate) !== 0,
                  timeRemap: selectedTimelineVideo.clip.timeRemap,
                  curveAsset,
                  curveClip: curveTarget,
                  authored: selectedTimelineVideo.clip.speedCurve !== undefined,
                  playheadUs: state.playheadUs - selectedTimelineVideo.clip.startUs,
                  durationUs: selectedTimelineVideo.clip.durationUs,
                  sourceInUs: selectedTimelineVideo.clip.sourceInUs,
                },
                onSpeedChange: changeSelectedClipSpeed,
              })}
          allObjects={previewVisualProject.visualObjects}
          playheadUs={state.playheadUs}
          project={previewVisualProject}
          timelineComposition={activeTimelineView.composition}
          {...(maskTarget === undefined
            ? {}
            : {
                maskTarget,
                maskProjectId: controlPlaneProject.controlPlaneProjectId,
                maskProjectTitle: controlPlaneProject.title,
                onMaskSettingsChange: (next: MaskSettings) =>
                  context.replaceVisualProject(
                    writeMaskSettings(context.visualProject, maskTarget.targetId, next),
                  ),
                onApplyMaskResult: (job: BrowserJob, current: () => MaskSettings | undefined) =>
                  applyMaskWorkerResult(job, maskTarget, current),
                onClearMask: () => {
                  const current = readMaskSettings(
                    context.visualProject,
                    maskTarget.targetId,
                    maskTarget.kind,
                  );
                  const { lastJob, ...withoutJob } = current;
                  void lastJob;
                  let next = writeMaskSettings(
                    context.visualProject,
                    maskTarget.targetId,
                    withoutJob,
                  );
                  if (maskTarget.kind === 'image' && maskTarget.objectId !== undefined)
                    next = clearImageMatte(next, maskTarget.objectId);
                  if (maskTarget.kind === 'video' && maskTarget.clipId !== undefined)
                    next = writeVideoMaskSource(next, maskTarget.clipId, undefined);
                  context.replaceVisualProject(next);
                  context.showToast('Mask cleared.', 'success');
                },
              })}
          {...(upscaleTarget === undefined
            ? {}
            : {
                upscaleTarget,
                upscaleProjectId: controlPlaneProject.controlPlaneProjectId,
                upscaleProjectTitle: controlPlaneProject.title,
                onUpscaleSettingsChange: (next: UpscaleSettings) =>
                  context.replaceVisualProject(
                    writeUpscaleSettings(context.visualProject, upscaleTarget.targetId, next),
                  ),
                onApplyUpscaleResult: (job: BrowserJob, settings: UpscaleSettings) =>
                  applyUpscaleWorkerResult(job, upscaleTarget, settings),
              })}
          audioState={context.audioState}
          onAudioChange={(next) => context.setAudioState(next)}
          onSetStatic={updateVisualProperty}
          onDispatch={context.dispatchProject}
          {...(selectedElementKind === 'adjust'
            ? {
                adjustmentLayer: {
                  ...(adjustmentTargetId === undefined ? {} : { targetClipId: adjustmentTargetId }),
                  targets: adjustmentTargets,
                },
                onAdjustmentTargetChange: (targetClipId: string) => {
                  if (objectId === undefined) return;
                  context.replaceVisualProject(
                    withEffectLayerTarget(visualProject, objectId, targetClipId),
                  );
                },
              }
            : {})}
          {...(selectedElementKind !== undefined &&
          isAdjustmentTargetKind(selectedElementKind) &&
          selectedTimelineEntry?.clip !== undefined
            ? {
                onCreateAdjustmentLayer: () =>
                  context.addAdjustmentLayer(selectedTimelineEntry.clip!.id),
              }
            : {})}
          onOpenAnimationGraph={context.openAnimationGraph}
          outputColorControls={
            <Suspense fallback={null}>
              <LazyColorPanel
                embedded
                project={visualProject}
                onChange={context.replaceVisualProject}
                onDispatch={context.dispatchProject}
                playheadUs={state.playheadUs}
              />
            </Suspense>
          }
          clipColorControls={(() => {
            const gradeableTimelineClip =
              selectedTimelineVideo !== undefined &&
              selectedElementKind !== 'audio' &&
              visualProject.assets[selectedTimelineVideo.clip.assetId]?.kind !== 'audio'
                ? selectedTimelineVideo
                : undefined;
            return (
              <Suspense fallback={null}>
                <LazyColorPanel
                  embedded
                  project={visualProject}
                  onChange={context.replaceVisualProject}
                  onDispatch={context.dispatchProject}
                  {...(gradeableTimelineClip === undefined
                    ? {}
                    : {
                        selectedClipId: gradeableTimelineClip.clip.id,
                        selectedClipName:
                          visualProject.assets[gradeableTimelineClip.clip.assetId]?.displayName ??
                          gradeableTimelineClip.clip.id,
                        selectedClipStartUs: gradeableTimelineClip.clip.startUs,
                        selectedClipDurationUs: gradeableTimelineClip.clip.durationUs,
                      })}
                  playheadUs={state.playheadUs}
                />
              </Suspense>
            );
          })()}
        />
      );
    }
    if (effectivePanelId === 'motion') {
      const objectId = resolveObjectIdForSelection(visualProject, state.selectedIds);
      const object = objectId === undefined ? undefined : visualProject.visualObjects[objectId];
      const motionTimelineComposition =
        context.timelineProject.compositions[context.timelineProject.rootCompositionId];
      return withFeatureHub(
        <MotionPanel
          object={object}
          allObjects={visualProject.visualObjects}
          compositionDurationUs={
            motionTimelineComposition === undefined
              ? 30_000_000
              : timelineEffectiveDurationUs(motionTimelineComposition)
          }
          playheadUs={state.playheadUs}
          onSeek={context.seek}
          onDispatch={context.dispatchProject}
          {...(state.selectedIds[0] !== undefined ? { selectedClipId: state.selectedIds[0] } : {})}
          onAddHtmlSceneToSelection={context.addHtmlSceneToSelectedClip}
        />,
      );
    }
    if (api.id === 'camera') {
      const composition = visualProject.compositions[visualProject.rootCompositionId];
      if (composition === undefined) return <p>Main composition is missing.</p>;
      return (
        <CameraPanel
          allObjects={visualProject.visualObjects}
          composition={composition}
          project={visualProject}
          playheadUs={state.playheadUs}
          onDispatch={context.dispatchProject}
        />
      );
    }
    if (!enhanceHub && effectivePanelId === 'audio') {
      const audioComposition =
        context.timelineProject.compositions[context.timelineProject.rootCompositionId];
      const audioTracks = audioComposition?.tracks ?? [];
      const audioClips = audioTracks.flatMap((track) => track.clips);
      const compositionId = context.timelineProject.rootCompositionId;
      const playbackTracks = timelinePlaybackTracks(compositionId, audioTracks, visualProject);
      const trackRows = playbackTracks.flatMap(({ classic: track, family }) => {
        if (track === undefined) return [];
        const bindings = context.audioState.buses.filter(
          (bus) => bus.track?.compositionId === compositionId && bus.track.trackId === track.id,
        );
        const clipIds = new Set(
          Object.values(context.timelineProject.compositions).flatMap((composition) =>
            composition.tracks.flatMap((item) => item.clips.map((clip) => clip.id)),
          ),
        );
        const conflict =
          bindings.length > 1 ||
          bindings.some(
            (bus) =>
              bus.id === 'master' ||
              context.audioState.buses.filter((item) => item.id === bus.id).length !== 1,
          ) ||
          context.audioState.buses.some(
            (bus) =>
              bus.track === undefined &&
              (bus.id === 'master'
                ? bus.inputs.some((id) => !clipIds.has(id))
                : bus.inputs.length > 0),
          );
        const supported =
          family === 'audio' &&
          track.clips.every(
            (clip) =>
              clip.kind === 'video' &&
              clip.timeRemap === undefined &&
              (clip.playbackRate ?? 1) !== 0 &&
              ['audio', 'video'].includes(visualProject.assets[clip.assetId]?.kind ?? ''),
          );
        return [
          {
            compositionId,
            trackId: track.id,
            label: track.name?.trim() || track.id,
            available: supported && !conflict,
          },
        ];
      });
      const clipIds = audioClips.map((clip) => clip.id);
      // Only root audio-lane leaves use AudioLaneMonitor. Visual/embedded and nested
      // preview paths need separate taps; do not attribute the master mix to them.
      let meterClipIds: readonly string[] = [];
      try {
        const candidates = flattenRootTimelineVideoClips(
          context.timelineProject,
          'audio',
          visualProject,
        ).filter(
          (clip) =>
            clip.compositionPath.length === 1 &&
            clip.timeRemap === undefined &&
            (clip.playbackRate ?? 1) !== 0 &&
            ['audio', 'video'].includes(visualProject.assets[clip.assetId]?.kind ?? ''),
        );
        const counts = new Map<string, number>();
        for (const clip of audioClips) counts.set(clip.id, (counts.get(clip.id) ?? 0) + 1);
        meterClipIds = candidates
          .filter((clip) => counts.get(clip.id) === 1)
          .map((clip) => clip.id);
      } catch {
        /* Unsupported nested timing has no trustworthy clip meter. */
      }

      // Clip names for the mixer rows: the media name, or "Audio N" in AudioPanel.
      const audioClipLabels: Record<string, string> = {};
      for (const clip of audioClips) {
        const mediaName =
          'assetId' in clip ? visualProject.assets[clip.assetId]?.displayName : undefined;
        const name = clipNameFromMedia(mediaName, '');
        if (name.length > 0) audioClipLabels[clip.id] = name;
      }
      const selectedClipIds = audioClips
        .filter((clip) => state.selectedIds.includes(clip.id))
        .map((clip) => clip.id);
      const selectedTrack = audioTracks.find((track) =>
        track.clips.some((clip) => state.selectedIds.includes(clip.id)),
      );
      const enhanceScopes: readonly AudioEnhanceScopeOption[] = [
        {
          id: 'selection',
          label: 'Selected',
          description:
            selectedClipIds.length === 0
              ? 'Select timeline clips to target them directly.'
              : `${selectedClipIds.length} selected clip${selectedClipIds.length === 1 ? '' : 's'}`,
          clipIds: selectedClipIds,
        },
        {
          id: 'track',
          label: 'Track',
          description:
            selectedTrack === undefined
              ? 'Select a timeline clip to target its track.'
              : `${selectedTrack.clips.length} clip${selectedTrack.clips.length === 1 ? '' : 's'} on ${selectedTrack.id}`,
          clipIds: selectedTrack?.clips.map((clip) => clip.id) ?? [],
        },
        {
          id: 'timeline',
          label: 'Timeline',
          description: `${clipIds.length} timeline clip${clipIds.length === 1 ? '' : 's'}`,
          clipIds,
        },
      ];
      return withFeatureHub(
        <AudioPanel
          clipIds={clipIds}
          trackRows={trackRows}
          readTrackAnalyser={context.readAudioTrackAnalyser}
          meterClipIds={meterClipIds}
          meterScope={context.timelineProject.id}
          readClipAnalyser={context.readAudioLaneAnalyser}
          clipLabels={audioClipLabels}
          enhanceScopes={enhanceScopes}
          audioState={context.audioState}
          onAudioPreview={context.setTransientAudioPreview}
          onAudioChange={(next, label) => context.setAudioState(next, label)}
          project={visualProject}
          playheadUs={state.playheadUs}
          onDispatch={context.dispatchProject}
          onRunBrowserDsp={(workflowId, targetClipIds) => {
            if (targetClipIds.length === 0)
              throw new Error('Select timeline clips before applying Browser DSP.');
            const effectKinds = [
              {
                kind: 'eq' as const,
                bands: [
                  { frequency: 120, gain: -2, q: 0.7, type: 'highpass' as const },
                  { frequency: 3_000, gain: 2, q: 0.8, type: 'peaking' as const },
                ],
              },
              {
                kind: 'compressor' as const,
                threshold: -18,
                ratio: 3,
                attackUs: 10_000,
                releaseUs: 120_000,
                knee: 6,
              },
              { kind: 'limiter' as const, ceiling: -1, releaseUs: 80_000 },
            ];
            const nextEffects = targetClipIds.flatMap((clipId) =>
              effectKinds.map((effect, index) => ({
                id: `browser-polish-${workflowId}-${clipId}-${index}`,
                targetId: clipId,
                effect,
              })),
            );
            context.setAudioState(
              {
                ...context.audioState,
                effects: nextEffects,
              },
              `Run ${workflowId} with Browser DSP`,
            );
            context.showToast(
              `Browser Voice Polish applied to ${targetClipIds.length} clip${targetClipIds.length === 1 ? '' : 's'}.`,
              'success',
            );
          }}
        />,
      );
    }
    if (enhanceHub && effectivePanelId === 'audio') {
      const rootAudioComp =
        context.timelineProject.compositions[context.timelineProject.rootCompositionId];
      const selectedSet = new Set(state.selectedIds);
      const audioCandidates = (rootAudioComp?.tracks ?? []).flatMap((track) =>
        track.clips.map((clip) => ({
          clipId: clip.id,
          label:
            clip.kind === 'video'
              ? (visualProject.assets[clip.assetId]?.displayName ?? clip.id)
              : clip.id,
          selected: selectedSet.has(clip.id),
          isDialogue: track.family === 'audio' || clip.kind === 'video',
          hasAudio: track.family === 'audio' || clip.kind === 'video',
          trackLocked: (track as { readonly locked?: boolean }).locked === true,
        })),
      );
      return withFeatureHub(
        <Suspense fallback={null}>
          <LazyAudioEnhancementPanel
            clips={audioCandidates}
            localWorkerReady={false}
            onApplyBrowserDsp={(presetId, eligibleClipIds) => {
              if (eligibleClipIds.length === 0) return;
              const effectKinds = [
                {
                  kind: 'eq' as const,
                  bands: [
                    { frequency: 120, gain: -2, q: 0.7, type: 'highpass' as const },
                    { frequency: 3_000, gain: 2, q: 0.8, type: 'peaking' as const },
                  ],
                },
                { kind: 'limiter' as const, ceiling: -1, releaseUs: 80_000 },
              ];
              const nextEffects = [
                ...context.audioState.effects,
                ...eligibleClipIds.flatMap((clipId) =>
                  effectKinds.map((effect, index) => ({
                    id: `enhance-dsp-${presetId}-${clipId}-${index}`,
                    targetId: clipId,
                    effect,
                  })),
                ),
              ];
              context.setAudioState(
                { ...context.audioState, effects: nextEffects },
                `Apply ${presetId} (Browser DSP)`,
              );
              context.showToast(
                `Applied ${presetId} to ${eligibleClipIds.length} clip${eligibleClipIds.length === 1 ? '' : 's'}.`,
                'success',
              );
            }}
            onStartLocalAiJob={(presetId) => {
              context.showToast(`${presetId} requires local AI runtime setup in Settings.`, 'info');
            }}
            onOpenRuntimeSettings={() => openUnifiedSettings('header-settings')}
          />
        </Suspense>,
      );
    }
    if (
      effectivePanelId === 'effects' ||
      (enhanceHub && (effectivePanelId === 'filters' || effectivePanelId === 'adjust'))
    ) {
      const objectId = resolveObjectIdForSelection(visualProject, state.selectedIds);
      const canApplyEffects =
        objectId !== undefined &&
        isSingleVideoClipSelected(context.timelineProject, state.selectedIds);
      return withFeatureHub(
        <EffectsPanel
          unified
          project={visualProject}
          objectId={objectId}
          canApplyEffects={canApplyEffects}
          onOpenInspectorEffect={() => context.activatePanel('inspector')}
          {...(treatmentTarget === undefined
            ? {}
            : {
                onCreateAdjustmentLayer: () =>
                  context.addTreatmentLayer('adjust', treatmentTarget.clip!.id),
                onCreateEffectLayer: () =>
                  context.addTreatmentLayer('effect', treatmentTarget.clip!.id),
              })}
          onDispatch={(command) => {
            context.dispatchProject({
              label: `Effect: ${(command.payload as { effectId: string }).effectId}`,
              commands: [command],
            } as unknown as VisualObjectTransaction);
          }}
          showToast={context.showToast}
        />,
      );
    }
    if (effectivePanelId === 'transitions') {
      return withFeatureHub(
        <TransitionsPanel
          delegateInspectorEditing
          onOpenTransitionInspector={() => context.activatePanel('inspector')}
          project={visualProject}
          timelineProject={context.timelineProject}
          selectedClipIds={state.selectedIds}
          storage={context.storage}
          onAddTransition={(t) =>
            context.replaceVisualProject({
              ...visualProject,
              transitions: [
                ...(visualProject.transitions ?? []),
                { ...t, id: `transition-${Date.now()}` },
              ],
            })
          }
          onRemoveTransition={(transitionId) =>
            context.replaceVisualProject({
              ...visualProject,
              transitions: (visualProject.transitions ?? []).filter((t) => t.id !== transitionId),
            })
          }
          onUpdateTransition={(transitionId, updates) =>
            context.replaceVisualProject({
              ...visualProject,
              transitions: (visualProject.transitions ?? []).map((t) =>
                t.id === transitionId ? { ...t, ...updates } : t,
              ),
            })
          }
          playheadUs={state.playheadUs}
          onDispatch={context.dispatchProject}
          showToast={context.showToast}
        />,
      );
    }
    if (effectivePanelId === 'looks' || (enhanceHub && effectivePanelId === 'color')) {
      const targetClipId = selectedTimelineVideo?.clip.id;
      const targetClipLabel =
        selectedTimelineVideo === undefined
          ? undefined
          : (visualProject.assets[selectedTimelineVideo.clip.assetId]?.displayName ??
            selectedTimelineVideo.clip.id);
      return withFeatureHub(
        <EnhanceLooksHost
          project={visualProject}
          revisionId={context.session.projectRevisionId}
          {...(targetClipId === undefined ? {} : { selectedClipId: targetClipId })}
          {...(targetClipLabel === undefined ? {} : { selectedClipLabel: targetClipLabel })}
          onApplied={(assignment) => {
            const update = buildGradeForLookAssignment(visualProject, assignment);
            if (update === undefined) return;
            context.dispatchProject({
              label: `${update.target.scope === 'clip' ? 'Clip' : 'Output'} look`,
              commands: [
                {
                  type: 'color.setGrade',
                  payload: { target: update.target, grade: update.grade },
                },
              ],
            });
            context.showToast(
              `Applied look ${assignment.lookId} to ${assignment.targetScope === 'clip' ? 'clip' : 'Output'}.`,
              'success',
            );
          }}
          onToggleBypass={(scope, nextBypassed) => {
            const update = buildGradeForLookBypassToggle(
              visualProject,
              scope,
              nextBypassed,
              targetClipId,
            );
            if (update === undefined) return;
            context.dispatchProject({
              label: `${update.target.scope === 'clip' ? 'Clip' : 'Output'} look bypass`,
              commands: [
                {
                  type: 'color.setGrade',
                  payload: { target: update.target, grade: update.grade },
                },
              ],
            });
          }}
          onOpenColorInspector={() => {
            context.activatePanel('inspector');
            setInspectorTabRequest((current) => ({
              tab: 'color',
              serial: (current?.serial ?? 0) + 1,
            }));
          }}
        />,
      );
    }
    if (effectivePanelId === 'color')
      return withFeatureHub(
        <Suspense fallback={null}>
          <LazyColorPanel
            project={visualProject}
            onChange={context.replaceVisualProject}
            onDispatch={context.dispatchProject}
            {...(selectedTimelineVideo === undefined
              ? {}
              : {
                  selectedClipId: selectedTimelineVideo.clip.id,
                  selectedClipName:
                    visualProject.assets[selectedTimelineVideo.clip.assetId]?.displayName ??
                    selectedTimelineVideo.clip.id,
                  selectedClipStartUs: selectedTimelineVideo.clip.startUs,
                  selectedClipDurationUs: selectedTimelineVideo.clip.durationUs,
                })}
            playheadUs={state.playheadUs}
          />
        </Suspense>,
      );
    if (effectivePanelId === 'captions' || effectivePanelId === 'voices')
      return withFeatureHub(
        <SpeechCaptionsPanel
          initialTab={effectivePanelId === 'voices' ? 'generate' : 'transcript'}
          project={visualProject}
          getImportProject={() =>
            importOwnerIsCurrent() ? context.session.visualProject : undefined
          }
          playheadUs={state.playheadUs}
          onSeek={context.seek}
          onDispatch={context.dispatchProject}
          onTranscribe={context.transcribe}
          onTrimWord={context.trimTranscriptWord}
          canTrimWords={context.canTrimTranscriptWords}
          wordTrimError={context.wordTrimError}
          transcriptionError={context.transcriptionError}
          onProjectPreview={context.setTransientVisualPreview}
          onProjectChange={(next) => context.replaceVisualProject(next)}
          onCreateCaptionTrack={context.addCaptionLayer}
          speechStatusSource={mediaControlPlaneClient}
          speechStatusResetKey={context.joyAgentRunProjectId}
          onGenerateSpeech={context.generateSpeech}
          {...(!isDesktopHost()
            ? {}
            : {
                onLoadConfiguredSpeechProfiles: listDesktopProviderProfiles,
                onLoadSpeechLibraryReferences: loadSpeechLibraryReferences,
                onImportSpeechLibraryReference: async (
                  reference: SpeechLibraryReference,
                  signal: AbortSignal,
                ) => {
                  const activeSession = context.session;
                  const expectedRevision = activeSession.historyCursorSequence;
                  const assertActiveProject = () => {
                    if (
                      signal.aborted ||
                      !isSpeechReferenceScopeActive() ||
                      activeSession.historyCursorSequence !== expectedRevision
                    )
                      throw new Error(
                        'The project changed while importing the reference. Choose it again.',
                      );
                  };
                  const existing = activeSession.visualProject.assets[reference.id];
                  if (
                    existing !== undefined &&
                    (existing.kind !== 'audio' ||
                      existing.sha256 !== reference.sha256 ||
                      existing.bytes !== reference.bytes)
                  )
                    throw new Error(
                      'The selected reference conflicts with an existing project asset.',
                    );
                  let imported:
                    | {
                        id: string;
                        kind: 'audio';
                        displayName: string;
                        sha256: string;
                        bytes: number;
                        descriptor: Awaited<ReturnType<typeof describeMedia>>;
                      }
                    | undefined;
                  const selected = await importSpeechLibraryReference(reference, {
                    load: (safe) => loadSpeechLibraryReference(safe, fetch, signal),
                    hash: hashOriginalBlob,
                    store: async (safe, blob) => {
                      assertActiveProject();
                      const file = new File([blob], safe.label, { type: safe.mimeType });
                      const descriptor = await describeMedia(file, 'audio', safe.mimeType);
                      assertActiveProject();
                      const cache = await originalAssetCachePromise;
                      await cacheSpeechLibraryReference(
                        cache,
                        safe,
                        blob,
                        hashOriginalBlob,
                        assertActiveProject,
                      );
                      assertActiveProject();
                      await storeMaterializedSpeechReference(
                        blob,
                        assertActiveProject,
                        (original) =>
                          storeDesktopSpeechReference({
                            id: safe.id,
                            displayName: safe.label,
                            sha256: safe.sha256,
                            bytes: safe.bytes,
                            descriptor,
                            original,
                          }),
                      );
                      imported = {
                        id: safe.id,
                        kind: 'audio',
                        displayName: safe.label,
                        sha256: safe.sha256,
                        bytes: safe.bytes,
                        descriptor,
                      };
                      return {
                        id: safe.id,
                        label: safe.label,
                        kind: 'audio' as const,
                        sha256: safe.sha256,
                        bytes: safe.bytes,
                      };
                    },
                  });
                  assertActiveProject();
                  if (imported === undefined)
                    throw new Error('The reference could not be imported.');
                  context.replaceVisualProject(
                    projectWithImportedAsset(activeSession.visualProject, imported),
                  );
                  return { id: selected.id, label: selected.label };
                },
              })}
          onAddSpeechCaptions={(documentId, document, clipId, clipStartUs, clipEndUs) => {
            const placedProject = withSpeechCaptionClipPlacement(
              session.visualProject,
              clipId,
              clipStartUs,
              clipEndUs,
              documentId,
            );
            const nextProject = {
              ...placedProject,
              captionDocuments: {
                ...placedProject.captionDocuments,
                [documentId]: document,
              },
            };
            session.dispatchCompound('Add speech captions', { document: nextProject });
            invalidateAgentPreviewAfterEdit(session);
            resyncTimelineMedia();
            setRevision((revision) => revision + 1);
          }}
          onAuditionSpeechReference={(assetId) => {
            const asset = visualProject.assets[assetId];
            if (asset === undefined || asset.kind !== 'audio') return undefined;
            const witness = context.getProjectWaveformWitness?.(assetId);
            const durationUs = asset.descriptor?.durationUs;
            const duration =
              durationUs !== undefined && durationUs > 0 ? durationUs / 1_000_000 : undefined;
            return {
              source: {
                key: `project:${context.joyAgentRunProjectId}:asset:${assetId}`,
                owner: VOICES_AUDITION_OWNER,
                ...(duration === undefined ? {} : { duration }),
                readOriginal: async (signal) => {
                  const blob = await context.loadProjectAssetBlob(assetId, signal);
                  if (blob === undefined) throw new Error('Audio source is not available yet.');
                  return blob;
                },
                resolve: async (signal) => {
                  const blob = await context.loadProjectAssetBlob(assetId, signal);
                  if (blob === undefined) throw new Error('Audio source is not available yet.');
                  const url = URL.createObjectURL(blob);
                  return { url, revoke: () => revokeDetachedObjectUrl(url) };
                },
              },
              ...(witness === undefined ? {} : { projectWitness: witness }),
              ...(asset.sha256 === undefined ? {} : { streamVersion: asset.sha256 }),
            };
          }}
          onOpenLocalAssets={() => context.activatePanel('media')}
        />,
      );
    if (effectivePanelId === 'text')
      return withFeatureHub(
        <TextPanel
          project={visualProject}
          session={context.session}
          selectedIds={state.selectedIds}
          playheadUs={state.playheadUs}
          onSelectClip={context.selectClips}
          onProjectPreview={context.setTransientVisualPreview}
          onProjectChange={context.replaceVisualProject}
          onProjectRevision={context.bumpProjectRevision}
          onImportProjectFont={context.importProjectFont}
          onRequestInspectorEdit={() => context.activatePanel('inspector')}
        />,
      );
    const cancelDroppedImport = () => {
      importProgressCoordinatorRef.current.cancelActiveBanner(
        () => libraryPlacementControllerRef.current?.cancelActive() ?? false,
      );
    };
    const handleDroppedFiles = async (files: readonly File[], target: DroppedFilesTarget) => {
      const orderedFiles = sortDroppedMediaFiles(files);
      if (orderedFiles.length === 0) return;
      let scope: ImportOwnerScope;
      try {
        scope = beginScopedImport(new AbortController(), target.surface !== 'media', true);
      } catch (error) {
        if (importOwnerIsCurrent()) context.showToast(retainImportFailure(error), 'error');
        return;
      }
      const controller = scope.controller;
      showImportProgress(scope, orderedFiles[0]?.name ?? 'Dropped media', orderedFiles.length);
      const importedAssets: BrowserAsset[] = [];
      const receipts: FolderDroppedReceipt[] = [];
      const publications: RetainedFolderPublication[] = [];
      const failures: { displayName: string; message: string }[] = [];
      let cancelled = false;
      let attached = false;
      let receiptSaved = true;
      try {
        const imported = await importDroppedMediaFiles({
          projectId: controlPlaneProject.controlPlaneProjectId,
          projectTitle: controlPlaneProject.title,
          files: orderedFiles,
          client: mediaControlPlaneClient,
          originalAssetCache: originalAssetCachePromise,
          signal: controller.signal,
          ...(scope.folderTarget === undefined ? {} : { folderTarget: scope.folderTarget }),
          onProgress: (progress) =>
            updateImportProgress(scope, progress, 'Dropped media', orderedFiles.length),
        });
        if (imported !== undefined) {
          // A cancelled batch can have zero attachable assets and still have
          // verified originals. Retain every receipt before testing scope.
          receipts.push(...(imported.folderReceipts ?? []));
          for (const receipt of receipts) {
            const publication: RetainedFolderPublication = {
              kind: 'confirmed',
              projectId,
              asset: receipt.asset,
              revision: receipt.revision,
              ...(receipt.cleanupWarning === true ? { cleanupWarning: true } : {}),
            };
            publications.push(publication);
            if (!persistFolderPublication(publication)) receiptSaved = false;
          }
          importedAssets.push(...imported.assets);
          failures.push(...imported.failures);
          cancelled = imported.cancelled;
          if (scope.canNotify() && imported.folderCount > 0)
            context.showToast('Folders are read one level deep.', 'info');
          if (scope.canNotify() && imported.skippedMessage !== undefined)
            context.showToast(imported.skippedMessage, 'info');
        } else if (scope.folderTarget === undefined && !isDesktopHost()) {
          for (const [index, file] of orderedFiles.entries()) {
            if (!scope.current()) {
              cancelled = true;
              break;
            }
            updateImportProgress(
              scope,
              { ratio: 0, fileName: file.name, current: index + 1, total: orderedFiles.length },
              file.name,
              orderedFiles.length,
              index + 1,
            );
            try {
              const asset = await importMediaFile({
                projectId: controlPlaneProject.controlPlaneProjectId,
                projectTitle: controlPlaneProject.title,
                file,
                client: mediaControlPlaneClient,
                originalAssetCache: originalAssetCachePromise,
                onProgress: (progress) =>
                  updateImportProgress(
                    scope,
                    {
                      ...progress,
                      fileName: file.name,
                      current: index + 1,
                      total: orderedFiles.length,
                    },
                    file.name,
                    orderedFiles.length,
                    index + 1,
                  ),
              });
              importedAssets.push(asset);
            } catch (error) {
              failures.push({
                displayName: file.name,
                message: error instanceof Error ? error.message : String(error),
              });
            }
          }
        } else {
          throw new Error('Desktop dropped-file import unavailable; no browser fallback.');
        }
        for (const failure of failures) retainImportFailure(failure.message, failure.displayName);
        // The final owner continuation is another asynchronous boundary.
        // No stale/cancelled operation may register or place any document asset.
        if (cancelled || !scope.current() || !receiptSaved) {
          if (scope.canNotify())
            context.showToast(
              publications.length > 0
                ? 'Import stopped. Verified originals were retained without attachment.' +
                    (receiptSaved ? '' : ' Receipt persistence needs reconciliation.')
                : 'Import stopped. No files were attached.',
              'info',
            );
          return;
        }
        if (importedAssets.length > 0) {
          const fence = () => {
            for (const asset of importedAssets)
              assertImportAttachment(
                scope,
                asset,
                receipts.find((r) => r.assetId === asset.id)?.cleanupWarning === true,
              );
          };
          const alreadyInLibrary = importedAssets.filter(
            (asset) => session.visualProject.assets[asset.id] !== undefined,
          ).length;
          if (target.surface === 'media') {
            const next = importedAssets.reduce(
              (project, asset) => projectWithImportedAsset(project, asset),
              session.visualProject,
            );
            fence();
            context.replaceVisualProject(next);
          } else {
            const composition = currentImportComposition(scope);
            const clipIds = importedAssets.map(
              (asset, index) =>
                (asset.kind === 'audio' ? 'voice' : 'clip') +
                '-' +
                asset.id +
                '-' +
                crypto.randomUUID() +
                '-' +
                index,
            );
            const placements = importedAssets.map((asset, index) => ({
              asset,
              clipId: clipIds[index]!,
              frame: { width: composition.width, height: composition.height },
            }));
            const locked = new Set(
              composition.tracks
                .filter(
                  (track) =>
                    track.locked === true ||
                    latestImportPlacementRef.current.timelineTrackFlags.find(
                      (flag) => flag.id === track.id,
                    )?.locked === true,
                )
                .map((track) => track.id),
            );
            const startUs = target.timeUs;
            const placement =
              target.surface === 'timeline'
                ? {
                    mode: target.newTrack ? ('new-track' as const) : ('timeline-track' as const),
                    startUs,
                    ...(target.trackId === undefined ? {} : { targetTrackId: target.trackId }),
                  }
                : { mode: 'first-free' as const, startUs };
            const transaction = buildTimelineMediaImportTransaction(
              composition,
              importedAssets,
              startUs,
              locked,
              (_asset, index) => clipIds[index]!,
              placement,
            );
            fence();
            latestImportPlacementRef.current.dispatchMediaPlacement(placements, transaction);
          }
          attached = true;
          for (const publication of publications) {
            // A native receipt can survive a per-file failure, so only mark
            // an original attached if this exact returned asset was committed.
            const wasAttached =
              publication.kind === 'confirmed' &&
              importedAssets.some((asset) => asset.id === publication.asset.id);
            if (wasAttached && !persistFolderPublication(publication, true)) receiptSaved = false;
          }
          if (scope.canNotify()) {
            window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
            const added = importedAssets.length - alreadyInLibrary;
            context.showToast(
              target.surface === 'media'
                ? added + ' new file(s) added to Project Assets.'
                : importedAssets.length + ' file(s) added to the timeline.',
              'success',
            );
            if (publications.some((p) => p.kind === 'confirmed' && p.cleanupWarning))
              context.showToast('Verified originals attached; staging cleanup is pending.', 'info');
            if (!receiptSaved)
              context.showToast(
                'Import attached; publication receipt persistence needs reconciliation.',
                'error',
              );
          }
        }
      } catch (error) {
        const detail = retainImportFailure(error);
        if (scope.canNotify())
          context.showToast(
            'Dropped media could not be attached: ' +
              detail +
              (publications.length > 0 && !attached ? ' Verified originals were retained.' : ''),
            'error',
          );
      } finally {
        if (scope.canNotify())
          for (const failure of failures)
            context.showToast(
              'Failed to import ' + failure.displayName + ': ' + failure.message,
              'error',
            );
        finishImportProgress(scope);
      }
    };

    // Start only after the chooser returns a nonempty selection. This
    // object survives rerenders but cannot be reused by a later gesture.
    const beginPickerBatch = (
      files: readonly File[],
      requireFolder = false,
      librarySource?: { readonly witness: string; readonly asset: BrowserAsset },
    ): TimelinePickerBatch => {
      if (files.length === 0) throw new Error('No files were selected.');
      const scope = beginScopedImport(new AbortController(), true, false);
      if (requireFolder && scope.folderTarget === undefined) {
        scope.controller.abort();
        finishImportProgress(scope);
        throw new Error('A saved project folder is required to import this library item.');
      }
      const publications = new Map<BrowserAsset, RetainedFolderPublication | undefined>();
      let finished = false;
      let placed = false;
      const current = () => !finished && scope.current();
      showImportProgress(scope, files[0]!.name, files.length);
      const importFile = async (file: File, index: number): Promise<BrowserAsset> => {
        if (!current() || files[index] !== file || placed)
          throw new Error('The original picker batch is no longer current.');
        updateImportProgress(
          scope,
          { ratio: 0, fileName: file.name, current: index + 1, total: files.length },
          file.name,
          files.length,
          index + 1,
        );
        try {
          const options = {
            projectId: controlPlaneProject.controlPlaneProjectId,
            projectTitle: controlPlaneProject.title,
            file,
            client: mediaControlPlaneClient,
            originalAssetCache: originalAssetCachePromise,
            onProgress: (progress: {
              ratio: number;
              fileName?: string;
              current?: number;
              total?: number;
            }) =>
              updateImportProgress(
                scope,
                { ...progress, fileName: file.name, current: index + 1, total: files.length },
                file.name,
                files.length,
                index + 1,
              ),
          };
          let asset: BrowserAsset;
          let publication: RetainedFolderPublication | undefined;
          if (scope.folderTarget !== undefined) {
            const result =
              librarySource === undefined
                ? await tryImportFolderMediaFile(
                    { ...options, folderTarget: scope.folderTarget },
                    scope.folderTarget,
                  )
                : await importLibraryFolderAssetToProject(
                    { ...options, files: [] },
                    scope.folderTarget!,
                    librarySource,
                  );
            if (result.kind !== 'imported')
              throw new Error(
                'This Desktop picker requires a verified project folder. No shared library fallback.',
              );
            asset = result.asset;
            publication = {
              kind: 'confirmed',
              projectId,
              asset,
              ...(result.cleanupWarning ? { cleanupWarning: true } : {}),
            };
            // Publication evidence is retained even if this gesture is now
            // cancelled, unmounted or superseded. Never attach stale results.
            if (!persistFolderPublication(publication))
              throw new Error(
                'Verified original ' +
                  asset.id +
                  ' retained; receipt persistence needs reconciliation.',
              );
            if (
              librarySource !== undefined &&
              (asset.sha256 !== librarySource.asset.sha256 ||
                asset.bytes !== librarySource.asset.bytes ||
                asset.kind !== librarySource.asset.kind)
            )
              throw new Error(
                'Library identity changed; the verified original was retained for reconciliation.',
              );
          } else {
            asset = await importMediaFile(options);
          }
          assertImportAttachment(
            scope,
            asset,
            publication?.kind === 'confirmed' && publication.cleanupWarning === true,
          );
          if (!current()) throw new Error('The picker batch ended before attachment.');
          publications.set(asset, publication);
          return asset;
        } catch (error) {
          retainImportFailure(error, file.name);
          throw error;
        }
      };
      const place: TimelinePickerBatch['place'] = (imported) => {
        if (
          !current() ||
          placed ||
          imported.length === 0 ||
          imported.some((asset) => !publications.has(asset as BrowserAsset)) ||
          new Set(imported).size !== imported.length
        )
          throw new Error('The picker batch identity changed; no media was attached.');
        const composition = currentImportComposition(scope);
        const targetView = timelineCompositionView(
          session.timelineProject,
          scope.destination.compositionId,
          scope.destination.instancePath,
        );
        if (targetView === undefined)
          throw new Error('The original timeline instance is unavailable.');
        const liveLocalPlayheadUs = timelineViewLocalTime(targetView, stateRef.current.playheadUs);
        const assets = imported.map((asset) => asset as BrowserAsset);
        const locked = new Set(
          composition.tracks
            .filter(
              (track) =>
                track.locked === true ||
                latestImportPlacementRef.current.timelineTrackFlags.find(
                  (flag) => flag.id === track.id,
                )?.locked === true,
            )
            .map((track) => track.id),
        );
        const clipIds = assets.map(
          (asset, index) =>
            (asset.kind === 'audio' ? 'voice' : 'clip') +
            '-' +
            asset.id +
            '-' +
            crypto.randomUUID() +
            '-' +
            index,
        );
        const transaction = buildTimelineMediaImportTransaction(
          composition,
          assets,
          liveLocalPlayheadUs,
          locked,
          (_asset, index) => clipIds[index]!,
          requireFolder ? { mode: 'first-free', startUs: liveLocalPlayheadUs } : undefined,
        );
        const placements = assets.map((asset, index) => ({
          asset,
          clipId: clipIds[index]!,
          frame: { width: composition.width, height: composition.height },
        }));
        for (const asset of assets) {
          const publication = publications.get(asset);
          assertImportAttachment(
            scope,
            asset,
            publication?.kind === 'confirmed' && publication.cleanupWarning === true,
          );
        }
        if (!current()) throw new Error('The picker batch ended before attachment.');
        latestImportPlacementRef.current.dispatchMediaPlacement(placements, transaction);
        placed = true;
        for (const asset of assets) {
          const publication = publications.get(asset);
          if (
            publication !== undefined &&
            !persistFolderPublication(publication, true) &&
            scope.canNotify()
          )
            context.showToast(
              'Import attached; publication receipt persistence needs reconciliation.',
              'error',
            );
          if (publication?.kind === 'confirmed' && publication.cleanupWarning && scope.canNotify())
            context.showToast('Verified original attached; staging cleanup is pending.', 'info');
        }
        if (scope.canNotify()) window.dispatchEvent(new Event(ASSET_LIBRARY_CHANGED_EVENT));
      };
      return {
        current,
        importFile,
        place,
        cancel: () => scope.controller.abort(),
        finish: () => {
          if (finished) return;
          finished = true;
          publications.clear();
          // No per-file finally clears progress; the batch always releases.
          if (scope.controller.signal.aborted && scope.canNotify())
            context.showToast(
              'Media import cancelled; confirmed originals, if any, were retained for reconciliation.',
              'info',
            );
          finishImportProgress(scope);
        },
      };
    };
    const importOwnedLibraryFiles = async (
      files: readonly File[],
      librarySource?: { readonly witness: string; readonly asset: BrowserAsset },
    ): Promise<void> => {
      await runOwnedLibraryImport(files, (selected) =>
        beginPickerBatch(selected, true, librarySource),
      );
    };
    const isFolderProjectBound = libraryPlacementFolder.isFolderBound;
    const resolveHtmlDraggedAssetForPlacement = async (
      assetId: string,
      surfaceGuard?: LibraryPlacementSurfaceGuard,
      commitInQueue?: (
        resolution: Extract<LibraryPlacementResolution, { kind: 'resolved' | 'passthrough' }>,
      ) => void | Promise<void>,
    ): Promise<LibraryPlacementResolution> => {
      const fence = libraryPlacementController.captureFence(undefined, surfaceGuard);
      if (!fence.isCurrent()) return { kind: 'aborted' };
      if (!isDesktopHost()) {
        const passthrough: Extract<LibraryPlacementResolution, { kind: 'passthrough' }> = {
          kind: 'passthrough',
          fence,
        };
        await commitInQueue?.(passthrough);
        return passthrough;
      }
      const existing = session.visualProject.assets[assetId];
      if (
        existing !== undefined &&
        (existing.kind === 'video' || existing.kind === 'audio' || existing.kind === 'image') &&
        !LIBRARY_CATALOG_ASSET_ID_PATTERN.test(assetId) &&
        libraryPlacementHostRef.current.missingAssetIds?.has(assetId) !== true
      ) {
        const reused: Extract<LibraryPlacementResolution, { kind: 'resolved' }> = {
          kind: 'resolved',
          asset: {
            id: existing.id,
            projectId,
            kind: existing.kind,
            displayName: existing.displayName,
            sha256: existing.sha256 ?? '',
            bytes: existing.bytes ?? 0,
            descriptor: existing.descriptor ?? { mimeType: 'application/octet-stream' },
            createdAt: 0,
            cloudBacked: false,
          },
          reused: true,
          fence,
          markAttached: () => undefined,
        };
        await commitInQueue?.(reused);
        return reused;
      }
      let lookedUp: Awaited<ReturnType<typeof getDesktopAssetLibraryEntry>>;
      try {
        lookedUp = await getDesktopAssetLibraryEntry(assetId);
      } catch (error) {
        if (fence.isCurrent() && importOwnerIsCurrent()) {
          context.showToast(
            `Unable to verify the asset library: ${
              error instanceof Error ? error.message : String(error)
            }`,
            'error',
          );
        }
        return { kind: 'aborted' };
      }
      if (!fence.isCurrent()) return { kind: 'aborted' };
      const match =
        isPlaceableCatalogBrowserAsset(lookedUp.entry) && lookedUp.entry.id === assetId
          ? lookedUp.entry
          : undefined;
      if (match === undefined || !lookedUp.libraryWitness) {
        if (isFolderProjectBound() || LIBRARY_CATALOG_ASSET_ID_PATTERN.test(assetId)) {
          if (importOwnerIsCurrent()) {
            context.showToast(
              'Unable to verify the asset library item. Refresh the Assets panel and try again.',
              'error',
            );
          }
          return { kind: 'aborted' };
        }
        const disposition = await libraryPlacementFolder.inspectFolderImport(projectId);
        if (!fence.isCurrent()) return { kind: 'aborted' };
        if (disposition.kind !== 'unbound') {
          if (importOwnerIsCurrent()) {
            context.showToast(
              'Unable to verify project folder binding; refresh the project and try again.',
              'error',
            );
          }
          return { kind: 'aborted' };
        }
        const passthrough: Extract<LibraryPlacementResolution, { kind: 'passthrough' }> = {
          kind: 'passthrough',
          fence,
        };
        await commitInQueue?.(passthrough);
        return passthrough;
      }
      return libraryPlacementController.resolve(
        { witness: lookedUp.libraryWitness, asset: match },
        {
          toastOnError: true,
          fence,
          ...(commitInQueue === undefined ? {} : { commitInQueue }),
        },
      );
    };
    if (api.id === 'timeline' || isCompoundTimelinePanelId(api.id)) {
      const compoundTab = isCompoundTimelinePanelId(api.id)
        ? context.openCompoundTabs?.find((entry) => entry.panelId === api.id)
        : undefined;
      const panelTimelineView =
        (compoundTab !== undefined
          ? timelineCompositionView(
              context.timelineProject,
              compoundTab.compositionId,
              compoundTab.instancePath,
            )
          : timelineCompositionView(
              context.timelineProject,
              context.timelineProject.rootCompositionId,
              [],
            )) ?? activeTimelineView;
      const panelPlayheadUs = timelineViewLocalTime(panelTimelineView, state.playheadUs);
      const panelDurationUs = timelineEffectiveDurationUs(panelTimelineView.composition);
      const panelMarkers = visualProject.markers
        .filter(
          (marker) =>
            marker.timeUs >= panelTimelineView.rootOffsetUs &&
            marker.timeUs <= panelTimelineView.rootOffsetUs + panelDurationUs,
        )
        .map((marker) => ({ ...marker, timeUs: marker.timeUs - panelTimelineView.rootOffsetUs }));
      const selectedObjectId = resolveObjectIdForSelection(visualProject, state.selectedIds);
      const selectedObject =
        selectedObjectId === undefined ? undefined : visualProject.visualObjects[selectedObjectId];
      return (
        <TimelinePanel
          editTool={context.editTool}
          {...(context.setEditTool ? { onEditToolChange: context.setEditTool } : {})}
          canUndo={context.canUndo}
          canRedo={context.canRedo}
          onUndo={context.undo}
          onRedo={context.redo}
          {...(context.openSubjectMasking
            ? { onOpenSubjectMasking: context.openSubjectMasking }
            : {})}
          surfaceAnchors={timelineAnchors}
          project={context.timelineProject}
          elementKinds={timelineElementKinds}
          transitions={visualProject.transitions ?? []}
          trackLabelColors={Object.fromEntries(
            (visualProject.timelineTrackDeck?.rows ?? [])
              .filter((row) => row.compositionId === panelTimelineView.composition.id)
              .map((row) => [row.trackId, row.labelColor]),
          )}
          activeCompositionId={panelTimelineView.composition.id}
          activeInstancePath={panelTimelineView.instancePath}
          onActiveCompositionChange={(compositionId, instancePath) => {
            if (instancePath.length > 0 && context.openCompoundTimelineTab !== undefined) {
              context.openCompoundTimelineTab(compositionId, instancePath);
              const nextView = timelineCompositionView(
                context.timelineProject,
                compositionId,
                instancePath,
              );
              if (
                nextView !== undefined &&
                !timelineViewContainsNavigationTime(nextView, state.playheadUs) &&
                nextView.playableRootStartUs < nextView.playableRootEndUs
              ) {
                context.seek(nextView.playableRootStartUs, []);
              }
              return;
            }
            if (instancePath.length === 0) {
              context.activatePanel('timeline');
            }
            setActiveTimelineComposition(compositionId, instancePath);
          }}
          playheadUs={panelPlayheadUs}
          playing={state.playing || (context.monitorTransport?.jkl.direction ?? 0) !== 0}
          selectedIds={state.selectedIds}
          agentPreview={
            agentPreviewState.timeline?.baseRevision === context.session.projectRevisionId
              ? agentPreviewState.timeline
              : undefined
          }
          agentPreviewSurfaceVisible={agentPreviewSurfaceVisible}
          onAgentPreviewRendered={acknowledgeTimelineAgentPreview}
          viewport={context.timelineViewport}
          onViewportChange={context.onTimelineViewportChange}
          trackFlags={context.timelineTrackFlags}
          onTrackFlagsChange={context.onTimelineTrackFlagsChange}
          autoFit={context.timelineAutoFit}
          onAutoFitChange={context.onTimelineAutoFitChange}
          snapping={context.timelineSnapping}
          onSnappingChange={context.onTimelineSnappingChange}
          onPasteClips={context.pasteClipsAtPlayhead}
          visualProject={visualProject}
          markers={panelMarkers}
          onRevealInFlow={context.revealInFlow}
          {...(context.dataLanes === undefined || context.artifacts === undefined
            ? {}
            : {
                dataLanes: context.dataLanes,
                artifacts: context.artifacts,
                onDispatchArtifacts: context.dispatchArtifacts,
              })}
          onOpenAssetLibrary={() => context.activatePanel('media')}
          missingAssetIds={context.missingAssetIds}
          confirmedMissingAssetIds={context.confirmedMissingAssetIds}
          onRelinkMissing={(assetId) => {
            setMissingReviewTargetAssetId(assetId);
            // Open recovery for the clicked clip.
            setMissingReviewRequested(true);
            context.activatePanel('media');
          }}
          onBeginMediaImport={beginPickerBatch}
          {...(context.droppedImportProgress === undefined
            ? {}
            : { droppedImportProgress: context.droppedImportProgress })}
          onCancelDroppedImport={cancelDroppedImport}
          assetDisplayNames={Object.fromEntries(
            Object.values(visualProject.assets).map((asset) => [asset.id, asset.displayName]),
          )}
          onImportFiles={handleDroppedFiles}
          onMediaPlacement={context.dispatchMediaPlacement}
          folderProjectBound={isFolderProjectBound()}
          {...(context.replaceAuthoredCurveSource === undefined
            ? {}
            : { onReplaceAuthoredCurveSource: context.replaceAuthoredCurveSource })}
          onResolveLibraryAssetForPlacement={(source, surfaceGuard, commitInQueue) =>
            libraryPlacementController.resolve(source, {
              toastOnError: true,
              ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
              ...(commitInQueue === undefined ? {} : { commitInQueue }),
            })
          }
          onResolveHtmlDraggedAssetForPlacement={resolveHtmlDraggedAssetForPlacement}
          onTogglePlayback={context.togglePlayback}
          onSeek={(timeUs) => context.seek(timelineViewRootTime(panelTimelineView, timeUs))}
          onSelectClips={context.selectClips}
          onToggleSelection={context.toggleSelection}
          onClearSelection={context.clearSelection}
          onDispatch={context.dispatchTimeline}
          projectRevisionId={context.session.projectRevisionId}
          onEditGesture={(compositionId, gesture, expectedRevisionId) => {
            // EDIT-01: rational ripple/roll/slip/slide/speed/freeze share the editor
            // session's one Undo stack, durable log and revision check.
            dispatchTimelineEditGesture(
              {
                timelineProject: context.session.timelineProject,
                visualProject: context.session.visualProject,
                projectRevisionId: context.session.projectRevisionId,
                dispatchTimeline: (transaction) => {
                  context.dispatchTimeline(transaction);
                  return context.session.timelineProject;
                },
              },
              compositionId,
              gesture,
              expectedRevisionId,
            );
          }}
          {...(selectedObject === undefined
            ? {}
            : { selectedObject, onPropertyDispatch: context.dispatchProject })}
          onAddMarker={(timeUs, label) => {
            const rootTimeUs = timelineViewRootTime(panelTimelineView, timeUs);
            const markerLabel = nextTimelineMarkerLabel(session.visualProject.markers, label);
            context.dispatchProject({
              label: `Add ${markerLabel}`,
              commands: [
                {
                  type: 'marker.add',
                  payload: {
                    marker: {
                      id: nextTimelineMarkerId(session.visualProject.markers, rootTimeUs),
                      timeUs: rootTimeUs,
                      label: markerLabel,
                      kind: 'marker',
                      color: JOY_COLORS.accent,
                    },
                  },
                },
              ],
            });
          }}
          onRemoveMarker={(id) =>
            context.dispatchProject({
              label: `Remove marker ${id}`,
              commands: [{ type: 'marker.remove', payload: { markerId: id } }],
            })
          }
          onEffectDrop={(effectId, clipId, _trackId) => {
            context.selectClips([clipId]);
            const objectId = resolveObjectIdForSelection(visualProject, [clipId]);
            if (!objectId) {
              context.showToast("Could not find this clip's target.", 'error');
              return;
            }
            const descriptor = effectRegistry.getEffect(effectId);
            if (!descriptor) return;
            const defaults: Record<string, unknown> = {};
            for (const p of descriptor.params) {
              defaults[p.key] = p.defaultValue;
            }
            context.dispatchProject({
              label: `Effect: ${effectId}`,
              commands: [{ type: 'effect.add', payload: { objectId, effectId, params: defaults } }],
            } as unknown as VisualObjectTransaction);
          }}
          onTransitionDrop={(transitionId, leftClipId, rightClipId, trackId) => {
            context.selectClips([leftClipId, rightClipId]);
            context.replaceVisualProject({
              ...visualProject,
              transitions: [
                ...(visualProject.transitions ?? []),
                {
                  id: `transition-${Date.now()}`,
                  trackId,
                  leftClipId,
                  rightClipId,
                  type: transitionId,
                  durationUs: 500_000,
                },
              ],
            });
          }}
          showToast={context.showToast}
        />
      );
    }
    if (api.id === 'shot-board') {
      const composition = activeTimelineView.composition;
      return (
        <LinkedShotBoard
          storyboard={
            <StoryboardEditor
              board={visualProject.storyboard}
              assets={visualProject.assets}
              onDispatch={context.dispatchProject}
              onPromoteToTimeline={() => {
                void import('./storyboard-promotion.js').then(
                  ({ applyStoryboardPromotionToSession }) => {
                    try {
                      applyStoryboardPromotionToSession(context.session);
                      context.bumpProjectRevision();
                    } catch (err) {
                      context.showToast(
                        err instanceof Error ? err.message : 'Storyboard promotion failed.',
                        'error',
                      );
                    }
                  },
                );
              }}
              onSyncFromTimeline={() => {
                void import('./storyboard-promotion.js').then(({ applyTimelineSyncToSession }) => {
                  try {
                    applyTimelineSyncToSession(context.session);
                    context.bumpProjectRevision();
                  } catch (err) {
                    context.showToast(
                      err instanceof Error ? err.message : 'Timeline sync failed.',
                      'error',
                    );
                  }
                });
              }}
            />
          }
          cards={buildLinkedShotCards(context.timelineProject, visualProject, composition)}
          compositionName={composition.name}
          revisionId={context.session.projectRevisionId}
          selectedIds={state.selectedIds}
          playheadUs={timelineViewPlayableLocalTime(activeTimelineView, state.playheadUs)}
          playableSpan={{
            startUs: activeTimelineView.playableRootStartUs - activeTimelineView.rootOffsetUs,
            endUs: activeTimelineView.playableRootEndUs - activeTimelineView.rootOffsetUs,
          }}
          onNavigate={(card) => {
            // Resolve the actual current clip, never a detached planning copy.
            const clip = composition.tracks
              .find((track) => track.id === card.trackId)
              ?.clips.find((entry) => entry.id === card.clipId);
            if (clip === undefined) return;
            const rootTimeUs = timelineViewPlayableClipSeek(
              activeTimelineView,
              clip.startUs,
              clip.durationUs,
            );
            if (rootTimeUs === undefined) return;
            context.seek(rootTimeUs, [clip.id]);
          }}
        />
      );
    }
    if (api.id === 'flow')
      return (
        <DualLensPanel
          projection={context.dualLensProjection}
          transitions={visualProject.transitions ?? []}
          storage={context.storage}
          playheadUs={state.playheadUs}
          playing={state.playing || (context.monitorTransport?.jkl.direction ?? 0) !== 0}
          selectedClipIds={state.selectedIds}
          timelineViewport={context.timelineViewport}
          onTimelineViewportChange={context.onTimelineViewportChange}
          trackFlags={context.timelineTrackFlags}
          onTrackFlagsChange={context.onTimelineTrackFlagsChange}
          compositionId={context.timelineProject.rootCompositionId}
          onDispatch={context.dispatchTimeline}
          onTogglePlayback={context.togglePlayback}
          onSeek={context.seek}
          onSelectClips={context.selectClips}
          onRevealOnTimeline={context.revealOnTimeline}
          markers={visualProject.markers}
          onAddMarker={(timeUs, label) => {
            const markerLabel = nextTimelineMarkerLabel(session.visualProject.markers, label);
            context.dispatchProject({
              label: `Add ${markerLabel}`,
              commands: [
                {
                  type: 'marker.add',
                  payload: {
                    marker: {
                      id: nextTimelineMarkerId(session.visualProject.markers, timeUs),
                      timeUs,
                      label: markerLabel,
                      kind: 'marker',
                      color: JOY_COLORS.accent,
                    },
                  },
                },
              ],
            });
          }}
          onImportFiles={handleDroppedFiles}
          onRemoveMarker={(id) =>
            context.dispatchProject({
              label: `Remove marker ${id}`,
              commands: [{ type: 'marker.remove', payload: { markerId: id } }],
            })
          }
          {...(context.lensReveal === undefined ? {} : { reveal: context.lensReveal })}
          {...(context.workflowGraph === undefined
            ? {}
            : {
                workflowGraph: context.workflowGraph,
                onDispatchGraph: context.dispatchGraph,
                specialistReview: (
                  <SpecialistReviewPanel
                    timeline={context.timelineProject}
                    creative={visualProject}
                    compositionId={context.timelineProject.rootCompositionId}
                    selectedClipIds={state.selectedIds}
                    projectId={context.timelineProject.id}
                    revisionId={() => context.session.projectRevisionId}
                    onApplyChangeSet={(label, document, artifacts, timelineTransaction) => {
                      context.session.dispatchCompound(label, {
                        document,
                        artifacts,
                        ...(timelineTransaction === undefined
                          ? {}
                          : { timeline: timelineTransaction }),
                      });
                      context.bumpProjectRevision();
                    }}
                  />
                ),
              })}
        />
      );
    if (api.id === 'jobs') {
      return (
        <JobsPanel
          projectId={controlPlaneProject.controlPlaneProjectId}
          projectTitle={controlPlaneProject.title}
        />
      );
    }
    if (effectivePanelId === 'media')
      return withFeatureHub(
        <AssetLibraryPanel
          projectId={controlPlaneProject.controlPlaneProjectId}
          projectTitle={controlPlaneProject.title}
          storage={context.storage}
          getProjectWaveformWitness={context.getProjectWaveformWitness}
          onAddSticker={(asset) => {
            if (isFolderProjectBound() && LIBRARY_CATALOG_ASSET_ID_PATTERN.test(asset.assetId)) {
              context.showToast(
                'Unable to add an unimported library asset directly to this project folder.',
                'error',
              );
              return;
            }
            void context.addStickerFromAsset(asset);
          }}
          onAddToTimeline={(asset, fence) => {
            if (fence !== undefined) {
              libraryPlacementController.placeAtCapturedDestination(asset, fence);
              return;
            }
            addAssetToTimeline(asset);
          }}
          onAdd3dModelToTimeline={async (model) => {
            const [
              { readDesktopLibrary3dModel },
              { importGlbToSceneDocument },
              { addEditableSceneClipWithUndo },
            ] = await Promise.all([
              import('./desktop-client.js'),
              import('@joy-media/project-schema'),
              import('./scene-clip-runtime.js'),
            ]);
            const { data } = await readDesktopLibrary3dModel(model.relativePath, model.libraryRoot);
            const { scene } = importGlbToSceneDocument(data);
            const namedScene = { ...scene, name: model.title };
            const insertion = addEditableSceneClipWithUndo(session, {
              scene: namedScene,
              playheadUs: stateRef.current.playheadUs,
              token: `lib3d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
            });
            setRevision((current) => current + 1);
            context.showToast(`Added 3D model "${model.title}" to timeline.`, 'info');
            return insertion.clipId;
          }}
          folderProjectBound={isFolderProjectBound()}
          onCapturePlacementFence={() => libraryPlacementController.captureFence()}
          onResolveLibraryAssetForPlacement={(source, commitInQueue, surfaceGuard, fence) =>
            libraryPlacementController.resolve(source, {
              toastOnError: false,
              ...(fence === undefined ? {} : { fence }),
              ...(commitInQueue === undefined ? {} : { commitInQueue }),
              ...(surfaceGuard === undefined ? {} : { surfaceGuard }),
            })
          }
          onImportFiles={(files) => handleDroppedFiles(files, { surface: 'media' })}
          onImportFilesToTimeline={(files) => importOwnedLibraryFiles(files)}
          onImportLibraryToTimeline={async (witness, asset) => {
            const fence = libraryPlacementController.captureFence();
            const resolution = await libraryPlacementController.resolve(
              { witness, asset, isAdditional: true },
              {
                toastOnError: false,
                fence,
                commitInQueue: async (resolved) => {
                  if (resolved.kind === 'passthrough') return;
                  const activeFence = resolved.fence ?? fence;
                  if (!activeFence.isCurrent()) {
                    await resolved.rollbackAttachment?.();
                    return;
                  }
                  await resolved.prepareAttachment?.();
                  if (!activeFence.isCurrent()) {
                    await resolved.rollbackAttachment?.();
                    return;
                  }
                  try {
                    libraryPlacementController.placeAtCapturedDestination(
                      {
                        assetId: resolved.asset.id,
                        kind: resolved.asset.kind,
                        displayName: resolved.asset.displayName,
                        sha256: resolved.asset.sha256,
                        bytes: resolved.asset.bytes,
                        descriptor: resolved.asset.descriptor,
                      },
                      activeFence,
                    );
                  } catch (placementError) {
                    await resolved.rollbackAttachment?.();
                    throw placementError;
                  }
                  resolved.markAttached?.();
                },
              },
            );
            if (resolution.kind === 'passthrough') {
              throw new Error(
                'A saved project folder is required to import library files larger than 32 MB.',
              );
            }
          }}
          {...(context.droppedImportProgress === undefined
            ? {}
            : { droppedImportProgress: context.droppedImportProgress })}
          onCancelDroppedImport={cancelDroppedImport}
          onEditWithAi={(asset) => {
            const owner = context.joyCodeAttachmentOwner;
            if (owner !== undefined && owner.projectId === context.joyAgentRunProjectId)
              context.joyCodeAttachmentChips.attach(asset, owner);
            context.activatePanel('agent');
            return owner !== undefined && owner.projectId === context.joyAgentRunProjectId;
          }}
          onOpenAssetSettings={(section = 'folders') => {
            setAssetLibrarySettingsFocus(section);
            setAssetLibrarySettingsOpen(true);
          }}
          missingMedia={{
            host: missingMediaHostFor(context.session),
            revision: `${context.session.projectRevisionId}:${context.missingMediaTick ?? 0}`,
            onChanged: () => {
              resyncTimelineMedia();
              const nextAudio = readProjectAudio();
              audioStateRef.current = nextAudio;
              setAudioStateRaw(nextAudio);
              setRevision((current) => current + 1);
              setMissingMediaTick((current) => current + 1);
            },
            reviewRequested: currentMissingMediaReviewRequested(
              context.missingReviewRequested,
              missingReviewRequested,
            ),
            reviewTargetAssetId: context.missingReviewTargetAssetId,
            onReviewRequestHandled: context.onMissingReviewRequestHandled,
          }}
          projectAssets={visualProject.assets}
          loadProjectAssetBlob={context.loadProjectAssetBlob}
        />,
      );
    if (api.id === 'agent') {
      const nativeApprovalProps = nativeApprovalPanelPropsRef.current;
      return (
        <AgentPanel
          storage={context.storage}
          sessionCoordinator={nativeApprovalProps.sessionCoordinator}
          telegramChannelBridge={nativeApprovalProps.telegramChannelBridge}
          {...(nativeApprovalProps.nativeProjectSessionHostFactory === undefined
            ? {}
            : {
                nativeProjectSessionHostFactory:
                  nativeApprovalProps.nativeProjectSessionHostFactory,
              })}
          onJoyCodeSessionIdentityChange={setJoyCodeSessionId}
          attachmentProjectId={context.joyAgentRunProjectId}
          projectTitle={controlPlaneProject.title}
          onProjectAssetAttached={(asset) =>
            context.replaceVisualProject(
              projectWithImportedAsset(context.session.visualProject, asset),
            )
          }
          initialJoyCodeSessionId={
            context.joyCodeAttachmentOwner?.projectId === context.joyAgentRunProjectId
              ? context.joyCodeAttachmentOwner.sessionId
              : context.initialJoyCodeAttachmentOwner.sessionId
          }
          onJoyCodeAttachmentOwnerChange={context.setJoyCodeAttachmentOwner}
          {...(nativeApprovalProps.nativeSave === undefined
            ? {}
            : {
                nativeApprovalRequired: nativeApprovalProps.nativeApprovalRequired,
                ...(nativeApprovalProps.nativeApprovalHost === undefined
                  ? {}
                  : {
                      nativeApproval: {
                        host: nativeApprovalProps.nativeApprovalHost,
                        catalogProjectId: projectId,
                        observedRevision: nativeApprovalProps.nativeSave.confirmedRevision,
                        beginApprovedWrite: nativeApprovalProps.nativeSave.beginApprovedWrite,
                        acceptProjectedHead: nativeApprovalProps.nativeSave.acceptProjectedHead,
                      },
                    }),
              })}
          loadProjectAssetBlob={context.loadProjectAssetBlob}
          project={context.timelineProject}
          selectedClipIds={state.selectedIds}
          playheadUs={context.pausedPlayheadUs ?? state.playheadUs}
          agentContext={context.agentContext}
          onUndo={context.undo}
          onProjectRevision={context.bumpProjectRevision}
          session={context.session}
          onQcAudioApplied={(next) => {
            audioStateRef.current = next;
            setAudioStateRaw(next);
          }}
          settings={context.agentPolicy}
          {...(context.agentPanelCommand === undefined
            ? {}
            : { command: context.agentPanelCommand })}
          attachedAssetsForOwner={context.joyCodeAttachmentChips.get}
          onDetachAsset={context.joyCodeAttachmentChips.detach}
          onAttachAsset={context.joyCodeAttachmentChips.attach}
          creativeBriefOptedIn={context.creativeBriefOptedIn}
          creativeBriefRunner={context.creativeBriefRunner}
          onCreativeBriefOptIn={context.onCreativeBriefOptIn}
          joyAgentEngineClient={joyAgentEngineClient}
          onRefreshConnectionRoute={refreshAgentRoute}
          {...(context.activeAgentRoute === undefined ||
          context.activeAgentRoute.connectionId !== joyAgentEngineClient.getConfiguredProfileId?.()
            ? {}
            : { activeConnectionRoute: context.activeAgentRoute })}
          joyAgentRunController={context.joyAgentRunController}
          joyAgentRunProjectId={context.joyAgentRunProjectId}
          observationAdapterFactory={observationAdapterFactory}
          {...(desktopGenerationHost === undefined
            ? {}
            : {
                generationAdapter: desktopGenerationHost.adapter,
                generatedMedia: desktopGenerationHost.generatedMedia,
                localVisualAdapter: desktopGenerationHost.localVisual,
              })}
          {...(desktopStockHost === undefined ? {} : { createStockAdapter: desktopStockHost })}
          resolveAudioAssetUrl={resolveAudioAssetUrl}
          agentPresenceStore={appAgentPresenceStore}
          agentPreviewStore={appAgentPreviewStore}
          onOpenSettings={() => {
            setAgentSettingsTab('models');
            setAgentSettingsOpen(true);
          }}
          onSeek={context.seek}
        />
      );
    }
    if (api.id === 'scene3d') {
      return (
        <Scene3DPanel
          session={context.session}
          selectedClipIds={state.selectedIds}
          ownerVisible={agentPreviewSurfaceVisible}
          onAdd3DRender={context.addJoyCode3DRender}
          onSceneCommit={context.bumpProjectRevision}
        />
      );
    }
    if (api.id === 'history') {
      return <HistoryPanel entries={context.historyEntries} onJumpTo={context.jumpToHistory} />;
    }
    if (api.id === 'diagnostics')
      return (
        <PanelShell
          title="Diagnostics"
          iconUrl={panelTabIconUrl('diagnostics')}
          className="diagnostics-panel"
        >
          <p>Preview source: {context.playback.sourceQuality}</p>
          <p>
            {context.playback.decodedFrames} frames decoded / {context.playback.droppedFrames}{' '}
            frames dropped
          </p>
          <p>
            Presentation drops: {context.playback.presentationDrops}; decode misses:{' '}
            {context.playback.decodeMisses}
          </p>
          <p>
            A/V drift p95: {context.playback.p95DriftUs} µs; max: {context.playback.maxDriftUs} µs
          </p>
          <p>Longest stall: {context.playback.maxStallUs} µs</p>
        </PanelShell>
      );
    if (api.id === 'monitor')
      return (
        <MonitorPanel
          agentPreviewSurfaceVisible={agentPreviewSurfaceVisible}
          onAssetDrop={async (asset, librarySource, surfaceGuard) => {
            const fence = libraryPlacementController.captureFence(undefined, surfaceGuard);
            if (librarySource !== undefined) {
              let committedInQueue = false;
              const placePassthrough = async (
                activeFence: LibraryPlacementFence,
                passthroughResolution: Extract<LibraryPlacementResolution, { kind: 'passthrough' }>,
              ) => {
                if (!activeFence.isCurrent()) return;
                if (
                  isFolderProjectBound() &&
                  LIBRARY_CATALOG_ASSET_ID_PATTERN.test(asset.assetId)
                ) {
                  context.showToast(
                    'Unable to verify the asset library item. Refresh the Assets panel and try again.',
                    'error',
                  );
                  return;
                }
                await passthroughResolution.prepareAttachment?.();
                if (!activeFence.isCurrent()) return;
                const saved = session.visualProject.assets[asset.assetId];
                const baseAsset =
                  passthroughResolution.verifiedAsset === undefined
                    ? asset
                    : {
                        assetId: passthroughResolution.verifiedAsset.id,
                        kind: passthroughResolution.verifiedAsset.kind,
                        displayName: passthroughResolution.verifiedAsset.displayName,
                        sha256: passthroughResolution.verifiedAsset.sha256,
                        bytes: passthroughResolution.verifiedAsset.bytes,
                        descriptor: passthroughResolution.verifiedAsset.descriptor,
                      };
                const authoritativeAsset =
                  saved !== undefined &&
                  (saved.kind === 'video' || saved.kind === 'audio' || saved.kind === 'image')
                    ? {
                        assetId: saved.id,
                        kind: saved.kind,
                        displayName: saved.displayName,
                        sha256: saved.sha256 ?? baseAsset.sha256,
                        bytes: saved.bytes ?? baseAsset.bytes,
                        descriptor: {
                          mimeType: saved.descriptor?.mimeType ?? baseAsset.descriptor.mimeType,
                          ...(saved.descriptor?.durationUs === undefined
                            ? {}
                            : { durationUs: saved.descriptor.durationUs }),
                          ...(saved.descriptor?.width === undefined
                            ? {}
                            : { width: saved.descriptor.width }),
                          ...(saved.descriptor?.height === undefined
                            ? {}
                            : { height: saved.descriptor.height }),
                          ...(saved.descriptor?.animation === undefined
                            ? {}
                            : { animation: saved.descriptor.animation }),
                        },
                      }
                    : baseAsset;
                libraryPlacementController.placeAtCapturedDestination(
                  authoritativeAsset,
                  activeFence,
                );
              };
              let resolution: LibraryPlacementResolution;
              try {
                resolution = await libraryPlacementController.resolve(librarySource, {
                  toastOnError: true,
                  fence,
                  commitInQueue: async (resolved) => {
                    committedInQueue = true;
                    const activeFence = resolved.fence ?? fence;
                    if (resolved.kind === 'passthrough') {
                      await placePassthrough(activeFence, resolved);
                      return;
                    }
                    if (!activeFence.isCurrent()) {
                      await resolved.rollbackAttachment?.();
                      return;
                    }
                    await resolved.prepareAttachment?.();
                    if (!activeFence.isCurrent()) {
                      await resolved.rollbackAttachment?.();
                      return;
                    }
                    try {
                      libraryPlacementController.placeAtCapturedDestination(
                        {
                          assetId: resolved.asset.id,
                          kind: resolved.asset.kind,
                          displayName: resolved.asset.displayName,
                          sha256: resolved.asset.sha256,
                          bytes: resolved.asset.bytes,
                          descriptor: resolved.asset.descriptor,
                        },
                        activeFence,
                      );
                    } catch (placementError) {
                      await resolved.rollbackAttachment?.();
                      throw placementError;
                    }
                    resolved.markAttached?.();
                  },
                });
              } catch (error) {
                if (
                  importOwnerIsCurrent() &&
                  surfaceGuard?.signal?.aborted !== true &&
                  fence.signal?.aborted !== true
                ) {
                  context.showToast(
                    error instanceof Error ? error.message : String(error),
                    'error',
                  );
                }
                return;
              }
              if (resolution.kind === 'aborted') return;
              if (!committedInQueue && resolution.kind === 'passthrough') {
                try {
                  await placePassthrough(resolution.fence ?? fence, resolution);
                } catch (error) {
                  if (importOwnerIsCurrent()) {
                    context.showToast(
                      error instanceof Error ? error.message : String(error),
                      'error',
                    );
                  }
                }
              }
              return;
            }
            if (
              LIBRARY_CATALOG_ASSET_ID_PATTERN.test(asset.assetId) &&
              (isFolderProjectBound() || isDesktopHost())
            ) {
              context.showToast(
                'Unable to verify the asset library item. Refresh the Assets panel and try again.',
                'error',
              );
              return;
            }
            if (!fence.isCurrent()) return;
            libraryPlacementController.placeAtCapturedDestination(asset, fence);
          }}
          onFilesDrop={(files) =>
            handleDroppedFiles(files, { surface: 'monitor', timeUs: activeTimelinePlayheadUs })
          }
          {...(context.droppedImportProgress === undefined
            ? {}
            : { droppedImportProgress: context.droppedImportProgress })}
          onCancelDroppedImport={cancelDroppedImport}
          missingAssetIds={context.missingAssetIds}
          onRelinkMissing={() => {
            setMissingReviewTargetAssetId(undefined);
            setMissingReviewRequested(true);
            context.activatePanel('media');
          }}
        />
      );
    if (api.id === 'workflows') {
      return (
        <WorkflowsPanel
          session={context.session}
          storage={context.storage}
          selectedClipIds={state.selectedIds}
          playheadUs={state.playheadUs}
          onRun={async (workflowId, inputs) => {
            try {
              const outcome = await runWorkflow(
                context.session,
                workflowId,
                inputs,
                context.storage,
              );
              context.bumpProjectRevision();
              return outcome;
            } catch (error) {
              console.error('Failed to run workflow:', error);
              return {
                status: 'failed' as const,
                workflowId,
                runId: 'error',
                error: error instanceof Error ? error.message : String(error),
              };
            }
          }}
          onResume={async (runId, humanInputs) => {
            try {
              const outcome = await resumeWorkflow(
                context.session,
                runId,
                humanInputs,
                context.storage,
              );
              context.bumpProjectRevision();
              return outcome;
            } catch (error) {
              console.error('Failed to resume workflow:', error);
              return {
                status: 'failed' as const,
                workflowId: 'unknown',
                runId,
                error: error instanceof Error ? error.message : String(error),
              };
            }
          }}
        />
      );
    }
    if (api.id === 'plugins') {
      return <PluginsPanel pluginHost={context.pluginHost} onChange={context.bumpPluginRevision} />;
    }
    if (effectivePanelId === 'generate') {
      const seenImageRefs = new Set<string>();
      const libraryImageAssets: Array<{ readonly refId: string; readonly label: string }> = [];
      for (const asset of Object.values(context.session.visualProject.assets)) {
        if (asset.kind !== 'image' || seenImageRefs.has(asset.id)) continue;
        seenImageRefs.add(asset.id);
        libraryImageAssets.push({ refId: asset.id, label: asset.displayName });
      }
      for (const asset of context.catalogImageAssets) {
        if (seenImageRefs.has(asset.refId)) continue;
        seenImageRefs.add(asset.refId);
        libraryImageAssets.push(asset);
      }
      const captureMonitorFrame = async (): Promise<{ refId: string; label: string } | null> => {
        const canvas =
          document.querySelector<HTMLCanvasElement>(
            '.monitor-canvas-wrap canvas, .program-monitor canvas, canvas',
          ) ?? null;
        if (canvas === null) {
          showToast('No active monitor frame canvas is available to capture.', 'error');
          return null;
        }
        try {
          const label = `Monitor Frame (${Math.round(stateRef.current.playheadUs / 1_000)}ms)`;
          const dataUrl = canvas.toDataURL('image/png');
          const staged = await stageDesktopPersonalGenerationFrame(dataUrl, label);
          return { refId: staged.refId, label: staged.label };
        } catch (err) {
          const message = err instanceof Error ? err.message : '';
          showToast(
            message
              ? `Could not capture monitor frame: ${message}`
              : 'Could not capture monitor frame (tainted canvas).',
            'error',
          );
          return null;
        }
      };
      return withFeatureHub(
        <Suspense
          fallback={
            <div className="empty-hint" role="status">
              Loading Generation Studio…
            </div>
          }
        >
          <PersonalGenerationStudio
            projectId={controlPlaneProject.controlPlaneProjectId}
            standalone
            privacyMode={context.agentPolicy.privacyMode}
            libraryImageAssets={libraryImageAssets}
            onCaptureMonitorFrame={captureMonitorFrame}
            onOpenLocalBridgesSettings={() => {
              openUnifiedSettings('local-runtimes');
            }}
            onRevealLibraryAsset={(assetId) => {
              notifyAssetLibraryChanged();
              showToast(`Generated asset ${assetId} saved in Media Library.`, 'info');
            }}
            onPlaceOnTimeline={(assetId) => {
              void handlePlaceGeneratedAssetOnTimeline(assetId);
            }}
          />
        </Suspense>,
      );
    }
    if (effectivePanelId === 'templates') {
      return withFeatureHub(
        <TemplatesPanel
          storage={context.storage}
          directInsert
          onApplyTemplate={(seeded) => {
            buildContentTemplateTransaction(seeded, {
              session: context.session,
              selectedClipIds: state.selectedIds,
              playheadUs: stateRef.current.playheadUs,
            });
            setRevision((r) => r + 1);
          }}
          showToast={context.showToast}
        />,
      );
    }
    return (
      <article>
        <p>{`Panel ${panelLabel(api.id)}`}</p>
      </article>
    );
  }

  // Dockview forces a grid layout whenever this registry changes. Keeping it
  // stable prevents responsive panel rerenders from restoring old proportions
  // while a parent sash is being dragged.
  if (dockviewComponentsRef.current === null) {
    dockviewComponentsRef.current = { 'editor-panel': Panel };
  }
  const dockviewComponents = dockviewComponentsRef.current;
  const handleMissingReviewRequestHandled = useCallback(() => setMissingReviewRequested(false), []);
  const handleToggleSelection = useCallback(
    (id: string) =>
      setState((current) => ({
        ...current,
        selectedIds: toggleSelection({ clipIds: current.selectedIds }, id).clipIds,
      })),
    [],
  );
  const handleClearSelection = useCallback(
    () => setState((current) => ({ ...current, selectedIds: [] })),
    [],
  );
  const playbackSnapshot = retainPlaybackSnapshot(
    playbackSnapshotRef.current,
    playbackDiagnostics.current.snapshot(),
  );
  playbackSnapshotRef.current = playbackSnapshot;
  const speedCurvesEditable = nativeSave?.confirmedRevision !== undefined && folderBoundForTimeline;
  const importProjectFontAction = nativeSave === undefined ? undefined : importTextProjectFont;
  const workflowGraphForPanel = session.graphEnabled ? session.workflowGraph : undefined;
  const artifactsForPanel = session.graphEnabled ? session.artifacts : undefined;
  const confirmedSavedRevision = nativeSave?.confirmedRevision;
  const editorPanelContextValue = useMemo<EditorPanelContextValue>(() => {
    let cachedDualLensProjection: ReturnType<typeof buildDualLensProjection> | undefined;
    return {
      storage,
      state,
      monitorTextDraft,
      // Read by the panels through the context, not from a closure: the dock panels keep the
      // closure of their first render, so a workspace state value would never update there (defect 208).
      droppedImportProgress,
      missingAssetIds,
      confirmedMissingAssetIds,
      catalogImageAssets,
      pasteClipsAtPlayhead,
      missingReviewRequested,
      missingReviewTargetAssetId,
      onMissingReviewRequestHandled: handleMissingReviewRequestHandled,
      previewVideoFrame,
      previewVideoFrames,
      clipFrameCache: clipFrameCacheRef.current,
      clipFrameTick,
      timelineProject: session.timelineProject,
      visualProject: session.visualProject,
      pausedPlayheadUs,
      transientVisualPreview,
      setTransientVisualPreview,
      setTransientAudioPreview,
      controlPlaneProject,
      controlPlaneReady: controlPlaneProjectReady,
      loadProjectAssetBlob,
      getProjectWaveformWitness,
      applyOriginalImageFit,
      editTool,
      setEditTool,
      ...(speedCurvesEditable ? { editSpeedCurve, replaceAuthoredCurveSource } : {}),
      playback: playbackSnapshot,
      canUndo: session.canUndo,
      canRedo: session.canRedo,
      historyEntries,
      get dualLensProjection() {
        cachedDualLensProjection ??= buildDualLensProjection(
          session.timelineProject,
          session.visualProject,
          state.playheadUs,
          historyEntries,
        );
        return cachedDualLensProjection;
      },
      lensReveal,
      revealInFlow,
      revealOnTimeline,
      workflowGraph: workflowGraphForPanel,
      dispatchGraph,
      dataLanes,
      artifacts: artifactsForPanel,
      dispatchArtifacts,
      togglePlayback: toggleTransportPlayback,
      proxyPlayback,
      onProxyPlaybackChange: handleProxyPlaybackChange,
      seek,
      toggleSelection: handleToggleSelection,
      selectClips,
      clearSelection: handleClearSelection,
      resetWorkspace,
      dispatchTimeline,
      dispatchMediaPlacement,
      dispatchTimelineAndProjectAudio,
      updateVisualProperty,
      dispatchProject,
      replaceVisualProject,
      importProjectFont: importProjectFontAction,
      replaceVisualProjectAndAudio,
      addStickerFromAsset,
      addAdjustmentLayer,
      addTreatmentLayer,
      addCaptionLayer,
      addHtmlSceneToSelectedClip,
      makeSeedTitleEditable,
      addJoyCode3DRender,
      stickerTick,
      audioState,
      setAudioState,
      transcribe,
      trimTranscriptWord,
      canTrimTranscriptWords,
      wordTrimError,
      transcriptionError,
      generateSpeech,
      undo,
      redo,
      jumpToHistory,
      session,
      createTool,
      enhanceTool,
      onCreateToolChange: setCreateTool,
      onEnhanceToolChange: setEnhanceTool,
      activatePanel,
      animationGraphFocus,
      openAnimationGraph,
      agentContext,
      joyAgentRunController,
      joyAgentRunProjectId: projectId,
      agentPolicy,
      agentPanelCommand,
      inspectorTabRequest,
      onInspectorTabRequestApplied,
      openSubjectMasking,
      openCompoundTabs,
      openCompoundTimelineTab,
      creativeBriefOptedIn,
      creativeBriefRunner,
      onCreativeBriefOptIn,
      joyCodeAttachmentChips,
      joyCodeAttachmentOwner,
      initialJoyCodeAttachmentOwner,
      setJoyCodeAttachmentOwner,
      pluginHost,
      pluginRevision,
      missingMediaTick,
      folderBoundForTimeline,
      confirmedSavedRevision,
      nativeApprovalRequired,
      activeAgentRoute,
      bumpProjectRevision,
      bumpPluginRevision,
      showToast,
      timelineViewport,
      onTimelineViewportChange: setTimelineViewport,
      timelineTrackFlags,
      onTimelineTrackFlagsChange: setTimelineTrackFlags,
      timelineAutoFit,
      onTimelineAutoFitChange: setTimelineAutoFit,
      timelineSnapping: snapping,
      onTimelineSnappingChange: setSnappingPersisted,
      activeTimelineCompositionId,
      activeTimelineInstancePath,
      onActiveTimelineCompositionChange: setActiveTimelineCompositionId,
      monitorTransport,
      readPreviewMeterAnalyser,
      readMasterMeterSnapshot,
      resetMasterMeterOverload,
      readAudioLaneAnalyser,
      readAudioTrackAnalyser,
    };
  }, [
    storage,
    state,
    monitorTextDraft,
    droppedImportProgress,
    missingAssetIds,
    confirmedMissingAssetIds,
    catalogImageAssets,
    pasteClipsAtPlayhead,
    missingReviewRequested,
    missingReviewTargetAssetId,
    handleMissingReviewRequestHandled,
    previewVideoFrame,
    previewVideoFrames,
    clipFrameTick,
    session,
    pausedPlayheadUs,
    transientVisualPreview,
    controlPlaneProject,
    controlPlaneProjectReady,
    loadProjectAssetBlob,
    getProjectWaveformWitness,
    applyOriginalImageFit,
    editTool,
    speedCurvesEditable,
    editSpeedCurve,
    replaceAuthoredCurveSource,
    playbackSnapshot,
    historyEntries,
    lensReveal,
    revealInFlow,
    revealOnTimeline,
    workflowGraphForPanel,
    dispatchGraph,
    dataLanes,
    artifactsForPanel,
    dispatchArtifacts,
    toggleTransportPlayback,
    proxyPlayback,
    handleProxyPlaybackChange,
    seek,
    handleToggleSelection,
    selectClips,
    handleClearSelection,
    resetWorkspace,
    dispatchTimeline,
    dispatchMediaPlacement,
    dispatchTimelineAndProjectAudio,
    updateVisualProperty,
    dispatchProject,
    replaceVisualProject,
    importProjectFontAction,
    replaceVisualProjectAndAudio,
    addStickerFromAsset,
    addAdjustmentLayer,
    addTreatmentLayer,
    addCaptionLayer,
    addHtmlSceneToSelectedClip,
    makeSeedTitleEditable,
    addJoyCode3DRender,
    stickerTick,
    audioState,
    setAudioState,
    transcribe,
    trimTranscriptWord,
    canTrimTranscriptWords,
    wordTrimError,
    transcriptionError,
    generateSpeech,
    undo,
    redo,
    jumpToHistory,
    createTool,
    enhanceTool,
    activatePanel,
    animationGraphFocus,
    openAnimationGraph,
    agentContext,
    joyAgentRunController,
    projectId,
    agentPolicy,
    agentPanelCommand,
    inspectorTabRequest,
    onInspectorTabRequestApplied,
    openSubjectMasking,
    openCompoundTabs,
    openCompoundTimelineTab,
    creativeBriefOptedIn,
    creativeBriefRunner,
    onCreativeBriefOptIn,
    joyCodeAttachmentChips,
    joyCodeAttachmentOwner,
    initialJoyCodeAttachmentOwner,
    setJoyCodeAttachmentOwner,
    pluginHost,
    pluginRevision,
    missingMediaTick,
    folderBoundForTimeline,
    confirmedSavedRevision,
    nativeApprovalRequired,
    activeAgentRoute,
    bumpProjectRevision,
    bumpPluginRevision,
    showToast,
    timelineViewport,
    timelineTrackFlags,
    timelineAutoFit,
    snapping,
    setSnappingPersisted,
    activeTimelineCompositionId,
    activeTimelineInstancePath,
    setActiveTimelineCompositionId,
    monitorTransport,
    readPreviewMeterAnalyser,
    readMasterMeterSnapshot,
    resetMasterMeterOverload,
    readAudioLaneAnalyser,
    readAudioTrackAnalyser,
  ]);
  const processCounts = {
    active: exportHistory.filter((entry) => entry.status === 'running').length,
    attention: exportHistory.filter(
      (entry) =>
        entry.status === 'failed' ||
        entry.status === 'interrupted-retryable' ||
        entry.status === 'verification-required',
    ).length,
    completed: exportHistory.filter((entry) => entry.status === 'completed').length,
  };
  const visibleProcesses = exportHistory.filter((entry) => {
    if (processFilter === 'active') return entry.status === 'running';
    if (processFilter === 'attention')
      return (
        entry.status === 'failed' ||
        entry.status === 'interrupted-retryable' ||
        entry.status === 'verification-required'
      );
    if (processFilter === 'completed') return entry.status === 'completed';
    return true;
  });
  // Clip > Speed and the palette entry follow the Inspector's rule: only a video clip has a Speed tab.
  const supportsSpeed = selectedClipSupportsSpeed(session.timelineProject, state.selectedIds);
  const processGroups = [
    {
      id: 'running',
      label: 'Running',
      entries: visibleProcesses.filter((e) => e.status === 'running'),
    },
    {
      id: 'attention',
      label: 'Needs attention',
      entries: visibleProcesses.filter(
        (e) =>
          e.status === 'failed' ||
          e.status === 'interrupted-retryable' ||
          e.status === 'verification-required',
      ),
    },
    {
      id: 'completed',
      label: 'Completed',
      entries: visibleProcesses.filter((e) => e.status === 'completed'),
    },
  ] as const;

  return (
    <AgentPreviewProvider store={appAgentPreviewStore}>
      <AgentPresenceProvider store={appAgentPresenceStore}>
        <main dir={shellDirection} data-shell-direction={shellDirection}>
          <header className="app-header">
            {exportProgress !== undefined && (
              <div
                className="export-progress"
                role="progressbar"
                aria-label="Export encoding progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(exportProgress * 100)}
              >
                <span style={{ width: `${Math.min(100, exportProgress * 100).toFixed(1)}%` }} />
              </div>
            )}
            {exportStatus !== undefined && (
              <div className="export-toast" dir="ltr">
                <span role="status" aria-live="polite">
                  {exportStatus}
                </span>
                <button
                  type="button"
                  className="toast-close"
                  aria-label="Dismiss export status"
                  title="Dismiss export status"
                  onClick={() => setExportStatus(undefined)}
                >
                  <CloseIcon />
                </button>
              </div>
            )}
            <div className="header-group" role="group" aria-label="Brand">
              <span className="app-brand">
                <img
                  className="app-brand-logo"
                  src="/assets/JoyCodeNew_32x32.png"
                  alt=""
                  width={24}
                  height={24}
                  decoding="async"
                />
                <strong>{JOY_MEDIA_NAME}</strong>
              </span>
              <AppMenuBar
                canUndo={session.canUndo}
                canRedo={session.canRedo}
                hasSelection={state.selectedIds.length > 0}
                supportsSpeed={supportsSpeed}
                exporting={exporting}
                followedAgentRunId={followedAgentRunId}
                onToggleFollowAgentTarget={toggleFollowAgentTarget}
                onClearFollowAgentTarget={clearFollowAgentTarget}
                onAction={runMenuAction}
                onShowAgentTarget={showAgentTarget}
                onStopAgentRun={(runId) => {
                  activatePanel('agent');
                  issueAgentPanelCommand('stop', undefined, runId);
                }}
              />
            </div>
            {(nativeSave?.notice !== undefined || nativeSave?.recoveryHint !== undefined) && (
              <div className="desktop-project-save-notice">
                {nativeSave.notice !== undefined && <span role="status">{nativeSave.notice}</span>}
                {nativeSave.recoveryHint !== undefined && (
                  <span role="status">{nativeSave.recoveryHint}</span>
                )}
                <button className="ghost-button" type="button" onClick={nativeSave.reopen}>
                  Check saved revision
                </button>
              </div>
            )}
            <EditPlanStatus status={editPlanStatus} />
            <div className="header-spacer" aria-hidden="true" />
            <ProjectTitleEditor
              projectId={projectId}
              title={session.visualProject.title}
              unsaved={hasUnsavedChanges}
              disabled={savingProjectTitle}
              onRename={handleInlineProjectRename}
            />
            <div className="header-title-spacer-trailing" aria-hidden="true" />
            <div className="header-group" role="group" aria-label="Edit">
              <button
                className="icon-button"
                aria-haspopup="dialog"
                aria-expanded={paletteOpen}
                data-popup-trigger={POPUP_IDS.commandPalette}
                onClick={(event) => paletteMenu.toggle(event.currentTarget)}
                aria-label="Command palette"
                title="Command palette (Ctrl+K)"
              >
                <CommandPaletteIcon />
              </button>
              <button
                className="icon-button"
                onClick={switchEditorView}
                aria-label={
                  viewMode === 'vertical'
                    ? 'Switch to Widescreen layout'
                    : 'Switch to Vertical layout'
                }
                title={
                  viewMode === 'vertical'
                    ? 'Switch to Widescreen layout'
                    : 'Switch to Vertical layout'
                }
                aria-pressed={viewMode === 'widescreen'}
              >
                {viewMode === 'vertical' ? <VerticalViewIcon /> : <WideViewIcon />}
              </button>
              <WorkspaceSwitcher
                value={workspacePreset}
                onChange={switchWorkspacePreset}
                onReset={resetWorkspace}
                onOpenWorkbench={openWorkbench}
              />
              <button
                type="button"
                className="icon-button"
                ref={joyCodeToggleRef}
                aria-pressed={joyCodeVisible}
                aria-label={joyCodeVisible ? 'Hide Joy Code' : 'Show Joy Code'}
                title={joyCodeVisible ? 'Hide Joy Code' : 'Show Joy Code'}
                onClick={(event) => toggleJoyCode(event.currentTarget)}
              >
                <JoyCodeToggleIcon />
              </button>
              <button
                type="button"
                className="icon-button"
                onClick={restorePreviousWorkspace}
                aria-label="Restore layouts from before the last reset"
                title="Restore layouts from before the last reset"
              >
                <span aria-hidden="true">↶</span>
              </button>
              <button
                className="icon-button"
                onClick={toggleKeyboardShortcuts}
                aria-label="Keyboard shortcuts"
                title="Keyboard shortcuts (?)"
              >
                <PngMaskIcon src="/assets/24_keyboard.png" size={14} />
              </button>
            </div>
            <div className="header-group" role="group" aria-label="Deliver">
              <div className="header-menu" ref={formatMenu.rootRef}>
                <button
                  type="button"
                  className="header-format-btn"
                  aria-haspopup="dialog"
                  aria-expanded={formatMenu.open}
                  aria-controls={CANVAS_FORMAT_POPOVER_ID}
                  aria-pressed={formatMenu.open}
                  aria-label={`Format: ${formatReadout}${codecWarning === undefined ? '' : `. ${codecWarning}`}`}
                  title={`Format: ${formatReadout}. Canvas and export options.${codecWarning === undefined ? '' : ` ${codecWarning}`}`}
                  data-guide="Format"
                  data-popup-trigger={POPUP_IDS.canvasFormat}
                  onClick={(event) => formatMenu.toggle(event.currentTarget)}
                >
                  <AspectRatioIcon />
                  <span className="header-format-btn-label">{formatReadout}</span>
                  <span className="header-disclosure-chevron">
                    <ChevronDownIcon />
                  </span>
                  {codecWarning !== undefined && (
                    <span className="header-export-warning-badge" aria-hidden="true">
                      !
                    </span>
                  )}
                </button>
                <span className="sr-only" role="status">
                  {codecWarning ?? ''}
                </span>
                {formatMenu.open && (
                  <CanvasFormatPopover
                    popup={formatMenu}
                    width={exportCanvas.width}
                    height={exportCanvas.height}
                    presetId={exportPreset}
                    canvasOnly
                    sequenceFpsLabel={`${Number(
                      (
                        (session.timelineProject.compositions[
                          session.timelineProject.rootCompositionId
                        ]?.frameRate.num ?? 30) /
                        (session.timelineProject.compositions[
                          session.timelineProject.rootCompositionId
                        ]?.frameRate.den ?? 1)
                      ).toFixed(2),
                    )} fps`}
                    onApplyCanvas={requestFormatCanvas}
                    onApplyPreset={requestFormatPreset}
                    previewOptions={{
                      proxyPlayback,
                      onProxyPlaybackChange: handleProxyPlaybackChange,
                    }}
                    exportOptions={{
                      exporting,
                      normalizeAudio: normalizeExportLoudness,
                      videoFormat: exportVideoFormat,
                      codecVerifierAvailable,
                      onNormalizeAudioChange: setNormalizeExportLoudness,
                      onVideoFormatChange: setExportVideoFormat,
                      frameRateChoice: exportFrameRateChoice,
                      onFrameRateChoiceChange: setExportFrameRateChoice,
                      markedRange: exportMarkedRange,
                      onMarkedRangeChange: (value) => {
                        setExportMarkedRange(value);
                        if (value) setExportSelectedRanges(false);
                      },
                      selectedRanges: exportSelectedRanges,
                      onSelectedRangesChange: (value) => {
                        setExportSelectedRanges(value);
                        if (value) setExportMarkedRange(false);
                      },
                    }}
                  />
                )}
              </div>
              {pendingCanvasReframe !== undefined && (
                <CanvasReframeDialog
                  defaultMode={canvasReframeDefault}
                  source={pendingCanvasReframe.source}
                  target={pendingCanvasReframe.target}
                  skippedObjectCount={canvasReframeSkippedObjectCount(session.visualProject)}
                  cameraFramed={canvasReframeIsCameraFramed(session.visualProject)}
                  onApply={confirmCanvasReframe}
                  onCancel={() => setPendingCanvasReframe(undefined)}
                />
              )}
              <button
                type="button"
                className="header-export-btn"
                onClick={() => {
                  if (!exporting) setExportDialogOpen(true);
                }}
                aria-disabled={exporting}
                aria-label={
                  exporting
                    ? 'Exporting…'
                    : exportPresetWarning === undefined
                      ? 'Export MP4'
                      : `Export MP4. Warning: ${exportPresetWarning}`
                }
                title={
                  exportPresetWarning === undefined
                    ? 'Export MP4'
                    : `Export MP4. Warning: ${exportPresetWarning}`
                }
                data-guide={exporting ? 'Exporting…' : 'Export MP4'}
                aria-busy={exporting}
              >
                <ExportIcon />
                {exportPresetWarning !== undefined && (
                  <span
                    className="header-export-warning-badge"
                    role="img"
                    aria-label={`Export format warning: ${exportPresetWarning}`}
                    title={exportPresetWarning}
                  >
                    !
                  </span>
                )}
              </button>
              <button
                type="button"
                className="header-export-btn"
                disabled={exporting}
                onClick={() => void handleStillExport()}
                aria-label="Export PNG: current frame"
                title="Export the current frame of the saved project as PNG"
              >
                <ImageIcon />
              </button>
              {exporting && (
                <button
                  type="button"
                  className="icon-button"
                  onClick={cancelExport}
                  aria-label="Cancel export"
                  title="Cancel export"
                >
                  <CloseIcon />
                </button>
              )}
              <button
                type="button"
                className="icon-button"
                aria-label="Settings"
                title="Settings (Ctrl+,)"
                onClick={() => openUnifiedSettings('header-settings')}
              >
                <SettingsGearIcon size={14} />
              </button>
              <div className="header-menu" ref={processesMenu.rootRef}>
                <button
                  className="icon-button header-processes-trigger"
                  aria-label="Recent processes"
                  aria-haspopup="dialog"
                  aria-expanded={processesMenu.open}
                  title="Recent processes"
                  onClick={(event) => processesMenu.toggle(event.currentTarget)}
                >
                  <PngMaskIcon src="/assets/24_recent-exports.png" size={14} />
                  {processCounts.active + processCounts.attention > 0 && (
                    <span
                      className="process-center-count"
                      aria-label={`${processCounts.active + processCounts.attention} active or attention processes`}
                    >
                      {processCounts.active + processCounts.attention}
                    </span>
                  )}
                </button>
                {processesMenu.open && (
                  <section className="header-dropdown" role="dialog" aria-label="Recent processes">
                    <h3>Process Center</h3>
                    {exportHistory.length > 0 && (
                      <div className="process-filter-row" role="group" aria-label="Process filter">
                        {(
                          [
                            ['active', 'Active', processCounts.active],
                            ['attention', 'Needs attention', processCounts.attention],
                            ['completed', 'Completed', processCounts.completed],
                            ['all', 'All', exportHistory.length],
                          ] as const
                        ).map(([id, label, count]) => (
                          <button
                            key={id}
                            type="button"
                            className="process-filter-button"
                            aria-pressed={processFilter === id}
                            onClick={() => setProcessFilter(id)}
                          >
                            {label} <span>{count}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    {visibleProcesses.length === 0 ? (
                      <p className="empty-hint">No exports yet. Use Export to create an MP4.</p>
                    ) : (
                      <div className="process-groups">
                        {processGroups.map(
                          (group) =>
                            group.entries.length > 0 && (
                              <section
                                key={group.id}
                                className="process-group"
                                aria-label={group.label}
                              >
                                <h4>{group.label}</h4>
                                <ul className="process-list">
                                  {group.entries.map((entry) => (
                                    <li
                                      key={entry.id}
                                      className={`process-row process-${entry.status}`}
                                    >
                                      <span className="process-dot" aria-hidden="true" />
                                      <span className="process-name" dir="ltr">
                                        {entry.filename}
                                      </span>
                                      <span className="process-meta">
                                        <strong>
                                          {entry.status === 'running'
                                            ? 'Running'
                                            : entry.status === 'completed'
                                              ? entry.nativeSaveJobId !== undefined
                                                ? entry.nativeDelivery === 'saved'
                                                  ? 'Saved — final MP4 verified'
                                                  : 'Ready to save — final MP4 verified'
                                                : entry.verification?.status === 'verified'
                                                  ? 'Completed — final MP4 verified'
                                                  : 'Completed'
                                              : entry.status === 'interrupted-retryable'
                                                ? 'Interrupted — retry available'
                                                : entry.status === 'verification-required'
                                                  ? 'Verification required — retry'
                                                  : 'Failed — retry'}
                                        </strong>{' '}
                                        {entry.status === 'completed' &&
                                        entry.totalBytes !== undefined
                                          ? `${(entry.totalBytes / 1_048_576).toFixed(1)} MB${entry.verification?.status === 'verified' ? ' · final MP4 verified' : ''}`
                                          : entry.status !== 'completed'
                                            ? (entry.error ?? '')
                                            : 'Ready to download'}
                                        <ExportInternalCleanupNotice entry={entry} />
                                        {entry.nativeCacheCleanupId !== undefined && (
                                          <span> · {INTERNAL_EXPORT_CLEANUP_WARNING}</span>
                                        )}
                                      </span>
                                      {entry.status === 'completed' &&
                                      entry.nativeSaveJobId !== undefined ? (
                                        <button
                                          type="button"
                                          className="icon-button"
                                          onClick={() => void deliverNativeExport(entry)}
                                          aria-label={`Save ${entry.filename}`}
                                          title="Save MP4"
                                        >
                                          <DownloadIcon />
                                        </button>
                                      ) : (
                                        lastExportRef.current?.entryId === entry.id && (
                                          <a
                                            className="icon-button"
                                            href={lastExportRef.current.url}
                                            download={entry.filename}
                                            aria-label={`Download ${entry.filename} again`}
                                            title="Download again"
                                          >
                                            <DownloadIcon />
                                          </a>
                                        )
                                      )}
                                      {entry.status === 'completed' &&
                                        entry.nativeSaveJobId !== undefined &&
                                        !entry.nativeCacheUnavailable && (
                                          <button
                                            type="button"
                                            className="process-retry"
                                            onClick={() => void deliverNativeExport(entry, true)}
                                          >
                                            Save cached MP4
                                          </button>
                                        )}
                                      {(entry.status === 'failed' ||
                                        entry.status === 'interrupted-retryable' ||
                                        entry.status === 'verification-required' ||
                                        (entry.status === 'completed' &&
                                          entry.nativeDelivery === 'failed')) && (
                                        <button
                                          type="button"
                                          className="process-retry"
                                          onClick={() => void handleExport(entry)}
                                          disabled={exporting}
                                          aria-label={`Retry ${entry.filename}`}
                                        >
                                          Retry
                                        </button>
                                      )}
                                    </li>
                                  ))}
                                </ul>
                              </section>
                            ),
                        )}
                      </div>
                    )}
                  </section>
                )}
              </div>
            </div>
            {isDesktopHost() && (
              <div className="window-controls" role="group" aria-label="Window controls">
                <button
                  type="button"
                  className="window-control-btn window-control-minimize"
                  onClick={() => {
                    minimizeDesktopWindow().catch((err) =>
                      console.error('Failed to minimize window:', err),
                    );
                  }}
                  title="Minimize"
                  aria-label="Minimize window"
                >
                  <svg width="10" height="1" viewBox="0 0 10 1" fill="currentColor">
                    <rect width="10" height="1" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="window-control-btn window-control-maximize"
                  onClick={() => {
                    toggleMaximizeDesktopWindow()
                      .then((isMax) => setIsMaximized(isMax))
                      .catch((err) => console.error('Failed to toggle maximize window:', err));
                  }}
                  title={isMaximized ? 'Restore' : 'Maximize'}
                  aria-label={isMaximized ? 'Restore window' : 'Maximize window'}
                >
                  {isMaximized ? (
                    <svg
                      width="10"
                      height="10"
                      viewBox="0 0 10 10"
                      fill="none"
                      stroke="currentColor"
                    >
                      <rect x="2.5" y="0.5" width="7" height="7" strokeWidth="1" />
                      <polyline points="0.5,2.5 0.5,9.5 7.5,9.5 7.5,7.5" strokeWidth="1" />
                    </svg>
                  ) : (
                    <svg
                      width="10"
                      height="10"
                      viewBox="0 0 10 10"
                      fill="none"
                      stroke="currentColor"
                    >
                      <rect x="0.5" y="0.5" width="9" height="9" strokeWidth="1" />
                    </svg>
                  )}
                </button>
                <button
                  type="button"
                  className="window-control-btn window-control-close"
                  onClick={() => {
                    if (protectMonitorDraftNavigation()) return;
                    closeDesktopWindow().catch((err) =>
                      console.error('Failed to close window:', err),
                    );
                  }}
                  title="Close"
                  aria-label="Close window"
                >
                  <svg
                    width="10"
                    height="10"
                    viewBox="0 0 10 10"
                    stroke="currentColor"
                    strokeWidth="1.2"
                  >
                    <line x1="0" y1="0" x2="10" y2="10" />
                    <line x1="10" y1="0" x2="0" y2="10" />
                  </svg>
                </button>
              </div>
            )}
          </header>
          {savedTitleOpen && nativeSave?.pairedTitle !== undefined && (
            <PairedTitleProjectAction
              save={nativeSave}
              readDraft={() => readCompleteEditorSessionBundle(session)}
              onClose={() => setSavedTitleOpen(false)}
            />
          )}
          {monitorTextDraft.draft !== undefined && (
            <MonitorTextDraftControls controller={monitorTextDraft} />
          )}

          {paletteOpen && (
            <section
              ref={paletteMenu.rootRef}
              className="palette command-palette"
              role="dialog"
              aria-label="Command palette"
            >
              <input
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return;
                  const firstEnabled = searchActions(query).find(
                    (action) =>
                      !itemDisabled(action.item, {
                        canUndo: session.canUndo,
                        canRedo: session.canRedo,
                        hasSelection: state.selectedIds.length > 0,
                        supportsSpeed,
                        exporting,
                      }),
                  );
                  if (firstEnabled !== undefined) {
                    event.preventDefault();
                    runPaletteAction(firstEnabled.id);
                  }
                }}
                placeholder="Search commands"
              />
              {searchActions(query).map((action) => {
                const disabled = itemDisabled(action.item, {
                  canUndo: session.canUndo,
                  canRedo: session.canRedo,
                  hasSelection: state.selectedIds.length > 0,
                  supportsSpeed,
                  exporting,
                });
                return (
                  <button
                    key={action.id}
                    type="button"
                    role="option"
                    aria-selected={false}
                    disabled={disabled}
                    onClick={() => runPaletteAction(action.id)}
                  >
                    {action.title}
                    {action.shortcut !== '' && <kbd>{action.shortcut}</kbd>}
                  </button>
                );
              })}
            </section>
          )}
          <video ref={playbackVideoRef} className="playback-media" playsInline muted={false} />
          <input
            ref={projectPackageInputRef}
            type="file"
            accept=".joyproject.json,.json,application/vnd.joy-media.project+json"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.currentTarget.value = '';
              if (file !== undefined && !protectMonitorDraftNavigation())
                void onImportProjectFile(file);
            }}
          />
          <audio
            ref={playbackAudioRef}
            className="playback-media"
            aria-hidden="true"
            preload="auto"
          />
          <EditorPanelContext.Provider value={editorPanelContextValue}>
            <Scene3DWorkspaceProvider>
              <WorkspaceDock
                panel={dockviewComponents['editor-panel']}
                tab={PanelTab}
                actions={PanelHeaderActions}
                onReady={onReady}
              />
            </Scene3DWorkspaceProvider>
          </EditorPanelContext.Provider>
          {agentSettingsOpen && (
            <SettingsLoadBoundary onClose={() => setAgentSettingsOpen(false)}>
              <Suspense
                fallback={
                  <div className="settings-loading-state">
                    <span role="status">Loading Joy Code settings…</span>
                    <button type="button" onClick={() => setAgentSettingsOpen(false)}>
                      Cancel
                    </button>
                  </div>
                }
              >
                <JoyAgentSettingsDialog
                  policy={agentPolicy}
                  onPolicyChange={setAgentPolicy}
                  engineClient={joyAgentEngineClient}
                  {...(agentConnectionStatus === undefined
                    ? {}
                    : { status: agentConnectionStatus })}
                  onStatusChange={(next) => {
                    setAgentConnectionStatus(next);
                    if (next === undefined) {
                      appAgentPresenceStore.clear();
                      appAgentPreviewStore.clear();
                    }
                  }}
                  onNotice={showToast}
                  onOpenModelDrawer={() => {
                    setAgentSettingsOpen(false);
                    setAgentSettingsTab('models');
                    setModelDrawerOpen(true);
                  }}
                  onClose={() => setAgentSettingsOpen(false)}
                  initialTab={agentSettingsTab}
                />
              </Suspense>
            </SettingsLoadBoundary>
          )}
          {modelDrawerOpen && (
            <ModelDrawer
              open={modelDrawerOpen}
              onClose={() => {
                setModelDrawerOpen(false);
                setAgentSettingsOpen(true);
                setAgentSettingsTab('models');
              }}
              engineClient={joyAgentEngineClient}
              status={agentConnectionStatus}
              onStatusChange={(next) => {
                setAgentConnectionStatus(next);
                if (next === undefined) {
                  appAgentPresenceStore.clear();
                  appAgentPreviewStore.clear();
                }
              }}
              onNotice={showToast}
            />
          )}
          {exportDialogOpen && (
            <ExportDialog
              open={exportDialogOpen}
              busy={exporting}
              stage={(() => {
                const rootComp =
                  session.timelineProject.compositions[session.timelineProject.rootCompositionId];
                const clipEnds = (rootComp?.tracks ?? []).flatMap((track) =>
                  track.clips.map((clip) => clip.startUs + clip.durationUs),
                );
                const owner = monitorMarksOwnerRef.current;
                const liveMarks = monitorTransportRef.current.marks;
                const currentMarkedRange =
                  owner.projectId === projectId &&
                  owner.session === session &&
                  owner.rootId === session.timelineProject.rootCompositionId &&
                  liveMarks.inUs !== undefined &&
                  liveMarks.outUs !== undefined
                    ? { startUs: liveMarks.inUs, endUs: liveMarks.outUs }
                    : undefined;
                const currentSelectedRanges = (() => {
                  try {
                    return selectedRootExportRanges(
                      session.timelineProject,
                      session.visualProject,
                      state.selectedIds,
                    );
                  } catch {
                    return [];
                  }
                })();
                return {
                  projectId: session.visualProject.id,
                  projectTitle: session.visualProject.title,
                  rootCompositionId: session.timelineProject.rootCompositionId,
                  projectRevision: session.projectRevisionId,
                  historyCursorSequence: session.historyCursorSequence,
                  canvas: exportCanvas,
                  sequenceFrameRate: rootComp?.frameRate ?? { num: 30, den: 1 },
                  sequenceDurationUs: Math.max(1_000_000, ...clipEnds),
                  defaultPresetId: exportPreset,
                  ...(currentMarkedRange === undefined ? {} : { markedRange: currentMarkedRange }),
                  ...(currentSelectedRanges.length === 0
                    ? {}
                    : { selectedRanges: currentSelectedRanges }),
                  playheadTimeUs: Math.max(0, Math.round(state.playheadUs)),
                };
              })()}
              capabilities={{ codecVerifierAvailable }}
              defaults={{
                targetKind: 'mp4',
                presetId: exportPreset,
                videoCodec: exportVideoFormat,
                frameRateChoice: exportFrameRateChoice,
                rangeMode: exportSelectedRanges
                  ? 'selected'
                  : exportMarkedRange
                    ? 'in-out'
                    : 'full',
                audioNormalization: normalizeExportLoudness ? 'ebu-r128' : 'off',
              }}
              onCancel={() => setExportDialogOpen(false)}
              onApprove={async (approval) => {
                setExportVideoFormat(approval.manifest.videoCodec ?? 'h264');
                setNormalizeExportLoudness(approval.manifest.audioNormalization === 'ebu-r128');
                setExportMarkedRange(approval.rangeMode === 'in-out');
                setExportSelectedRanges(approval.rangeMode === 'selected');
                setExportDialogOpen(false);
                if (approval.targetKind === 'still-png') {
                  void handleStillExport(approval.filename);
                } else {
                  void startRequestedExport({
                    filename: approval.filename,
                    filenameStem: approval.filenameStem,
                    rangeMode: approval.rangeMode,
                    presetId: approval.presetId,
                    videoCodec: approval.manifest.videoCodec ?? 'h264',
                    normalize: approval.manifest.audioNormalization === 'ebu-r128',
                  });
                }
                return { ok: true };
              }}
            />
          )}
          {missingExportPrompt !== undefined && (
            <MissingExportDialog
              clips={missingExportPrompt.clips}
              fps={missingExportPrompt.fps}
              onRelink={() => {
                if (missingExportPrompt.batch !== undefined) cancelExport();
                setMissingExportPrompt(undefined);
                // Opens the Review dialog directly, and shows the banner even if it was hidden.
                setMissingReviewTargetAssetId(undefined);
                setMissingReviewRequested(true);
                activatePanel('media');
              }}
              onExportAnyway={() => {
                const retryEntry = missingExportPrompt.retryEntry;
                const sourceRange = missingExportPrompt.sourceRange;
                const owner = missingExportPrompt.owner;
                const batch = missingExportPrompt.batch;
                const suggestedFilename = missingExportPrompt.suggestedFilename;
                setMissingExportPrompt(undefined);
                if (batch !== undefined) void runSelectionExport(batch, true);
                else
                  void handleExport(retryEntry, {
                    allowMissing: true,
                    owner,
                    ...(sourceRange === undefined ? {} : { sourceRange }),
                    ...(suggestedFilename === undefined ? {} : { suggestedFilename }),
                  });
              }}
              onCancel={() => {
                if (missingExportPrompt.batch !== undefined) cancelExport();
                setMissingExportPrompt(undefined);
              }}
            />
          )}
          {unifiedSettingsEntry !== null && (
            <SettingsLoadBoundary label="Settings" onClose={() => setUnifiedSettingsEntry(null)}>
              <Suspense
                fallback={
                  <div className="settings-loading-state">
                    <span role="status">Loading settings…</span>
                    <button type="button" onClick={() => setUnifiedSettingsEntry(null)}>
                      Cancel
                    </button>
                  </div>
                }
              >
                <UnifiedSettingsDialog
                  open={unifiedSettingsEntry !== null}
                  entry={unifiedSettingsEntry}
                  returnFocusTo={unifiedSettingsReturnFocusRef.current}
                  projectId={projectId}
                  policy={agentPolicy}
                  onPolicyCommit={setAgentPolicy}
                  workhorseSlot={unifiedWorkhorseSlot}
                  onWorkhorseEffortCommit={handleWorkhorseEffortCommit}
                  runtimeAuthority={desktopRuntimeAuthority}
                  onOpenProviderVault={() => {
                    setUnifiedSettingsEntry(null);
                    setAgentSettingsOpen(true);
                  }}
                  onOpenLibraryStorage={(focus) => {
                    setUnifiedSettingsEntry(null);
                    if (focus) setAssetLibrarySettingsFocus(focus);
                    setAssetLibrarySettingsOpen(true);
                  }}
                  onRevealLibraryAsset={(assetId) => {
                    setUnifiedSettingsEntry(null);
                    notifyAssetLibraryChanged();
                    showToast(`Generated asset ${assetId} saved in Media Library.`, 'info');
                  }}
                  onPlaceOnTimeline={(assetId) => {
                    setUnifiedSettingsEntry(null);
                    void handlePlaceGeneratedAssetOnTimeline(assetId);
                  }}
                  onSlotsChanged={onRefreshWorkhorseSlot}
                  onClose={() => setUnifiedSettingsEntry(null)}
                />
              </Suspense>
            </SettingsLoadBoundary>
          )}
          {assetLibrarySettingsOpen && (
            <SettingsLoadBoundary
              label="Asset Library settings"
              onClose={() => setAssetLibrarySettingsOpen(false)}
            >
              <Suspense
                fallback={
                  <div className="settings-loading-state">
                    <span role="status">Loading Asset Library settings…</span>
                    <button type="button" onClick={() => setAssetLibrarySettingsOpen(false)}>
                      Cancel
                    </button>
                  </div>
                }
              >
                <AssetLibrarySettingsDialog
                  open={assetLibrarySettingsOpen}
                  focusSection={assetLibrarySettingsFocus}
                  onClose={() => setAssetLibrarySettingsOpen(false)}
                  onDirectoryChanged={notifyAssetLibraryChanged}
                  onStockKeysChanged={() =>
                    window.dispatchEvent(new Event(STOCK_PROVIDERS_CHANGED_EVENT))
                  }
                />
              </Suspense>
            </SettingsLoadBoundary>
          )}
          {(toasts.length > 0 ||
            (previewLimiterStatus !== 'disabled' && previewLimiterStatus !== 'active')) && (
            <div className="toast-container">
              {previewLimiterStatus !== 'disabled' && previewLimiterStatus !== 'active' && (
                <div
                  className={`toast ${previewLimiterStatus === 'loading' ? 'toast-info' : 'toast-error'}`}
                  role="alert"
                >
                  <span className="toast-message">
                    {previewLimiterStatus === 'loading'
                      ? 'Loading the master limiter. Preview audio is silent until it is ready.'
                      : 'Master limiter unavailable. Preview audio is silent; reopen the project to retry.'}
                  </span>
                </div>
              )}
              <div className="toast-list" aria-live="polite">
                {toasts.map((toast) => (
                  <div
                    key={toast.id}
                    className={`toast toast-${toast.kind ?? 'info'}`}
                    role="alert"
                  >
                    <span className="toast-message">{toast.message}</span>
                    {toast.action !== undefined && (
                      <button
                        type="button"
                        className="toast-action"
                        onClick={() => {
                          toast.action?.run();
                          setToasts((prev) => prev.filter((t) => t.id !== toast.id));
                        }}
                      >
                        {toast.action.label}
                      </button>
                    )}
                    <button
                      type="button"
                      className="toast-close"
                      aria-label="Dismiss"
                      title="Dismiss"
                      onClick={() => setToasts((prev) => prev.filter((t) => t.id !== toast.id))}
                    >
                      <CloseIcon />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
          {keyboardShortcutsOpen && (
            <div className="shortcuts-overlay" role="dialog" aria-label="Keyboard shortcuts">
              <div className="shortcuts-panel">
                <header className="shortcuts-header">
                  <h2>Keyboard Shortcuts</h2>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="Close shortcuts"
                    title="Close shortcuts"
                    onClick={() => setKeyboardShortcutsOpen(false)}
                  >
                    <CloseIcon />
                  </button>
                </header>
                <div className="shortcuts-list">
                  <Suspense fallback={<p role="status">Loading shortcut settings…</p>}>
                    <ShortcutEditor
                      overrides={shortcutOverrides}
                      onChange={changeShortcutOverrides}
                    />
                  </Suspense>
                </div>
              </div>
            </div>
          )}
          <Suspense fallback={null}>
            <LazyAgentPresenceOverlay
              store={appAgentPresenceStore}
              resolveTimeline={resolveTimelineAnchor}
              subscribeTimeline={timelineAnchors.subscribe}
              onRevealSurface={revealAgentPresenceSurface}
            />
          </Suspense>
        </main>
      </AgentPresenceProvider>
    </AgentPreviewProvider>
  );
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && typeof crypto.subtle !== 'undefined') {
    const buffer = await crypto.subtle.digest('SHA-256', bytes.buffer as ArrayBuffer);
    return Array.from(new Uint8Array(buffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return fallbackSha256Hex(bytes);
}

function recordValue(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

void sha256Hex;

function fallbackSha256Hex(bytes: Uint8Array): string {
  // RFC 6234 SHA-256 — used only when SubtleCrypto is unavailable (e.g. older
  // test environments). The browser path is what the export UI runs in.
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const l = bytes.length;
  const padLen = ((l + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(padLen);
  padded.set(bytes);
  padded[l] = 0x80;
  const bitLen = BigInt(l) * 8n;
  for (let i = 0; i < 8; i++) padded[padLen - 1 - i] = Number((bitLen >> BigInt(i * 8)) & 0xffn);
  const w = new Uint32Array(64);
  for (let chunk = 0; chunk < padLen; chunk += 64) {
    for (let i = 0; i < 16; i++)
      w[i] =
        (padded[chunk + i * 4]! << 24) |
        (padded[chunk + i * 4 + 1]! << 16) |
        (padded[chunk + i * 4 + 2]! << 8) |
        padded[chunk + i * 4 + 3]!;
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25);
      const ch = (e! & f!) ^ (~e! & g!);
      const temp1 = (h! + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22);
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!);
      const temp2 = (S0 + maj) >>> 0;
      h = g!;
      g = f!;
      f = e!;
      e = (d! + temp1) >>> 0;
      d = c!;
      c = b!;
      b = a!;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0]! + a!) >>> 0;
    H[1] = (H[1]! + b!) >>> 0;
    H[2] = (H[2]! + c!) >>> 0;
    H[3] = (H[3]! + d!) >>> 0;
    H[4] = (H[4]! + e!) >>> 0;
    H[5] = (H[5]! + f!) >>> 0;
    H[6] = (H[6]! + g!) >>> 0;
    H[7] = (H[7]! + h!) >>> 0;
  }
  return Array.from(H)
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}
