import type { ProjectWaveformWitness } from './witnessed-waveform.js';
import type { JoyAgentRunController } from './joy-agent/run-controller.js';
import { createContext, type RefCallback } from 'react';
import type { CreativeBriefV1, EditorContext } from '@joy-media/agent-tools';
import type { DroppedImportProgressState } from './DroppedImportProgress.js';
import type {
  ArtifactStore,
  ArtifactTransaction,
  CommandTransaction,
  GraphTransaction,
} from '@joy-media/commands';
import type { AudioState } from '@joy-media/commands';
import type { AudioPathStereoMeterSnapshot } from '@joy-media/audio-core';
import type { PlaybackDiagnosticsSnapshot, ImageDataLike } from '@joy-media/playback-engine';
import type {
  AnimatablePropertyV1,
  JoyProjectV1,
  SpikeProject,
  SpeedCurvePlacement,
  VideoClip,
  WorkflowGraphV2,
} from '@joy-media/project-schema';
import type { TimelineTrackView, TimelineViewport } from '@joy-media/timeline-engine';
import type { VideoFrameNode } from '@joy-media/render-ir';
import type { VisualObjectTransaction } from '@joy-media/property-system';
import type { ActiveAgentConnectionRoute, AgentPanelCommand } from './AgentPanel.js';
import type {
  JoyCodeAttachmentChips,
  JoyCodeAttachmentOwner,
} from './joy-code-attachment-chips.js';
import type { InspectorTabRequest } from './InspectorPanel.js';
import type { TimelineEditTool } from './TimelinePanel.js';
import type { AgentPolicyPreferences } from './agent-policy-settings.js';
import type { TreatmentLayerEffectSeed, TreatmentLayerKind } from './adjustment-layer.js';
import type { DataLane } from './data-lanes.js';
import type { DualLensProjection } from './dual-lens-model.js';
import type { LensRevealRequest } from './dual-lens-reveal.js';
import type { HistoryEntry, EditorSession } from './editor-session.js';
import type { FeatureToolId } from './feature-architecture.js';
import type { createEditorPluginHost } from './plugin-host.js';
import type { ControlPlaneProjectBinding } from './project-control-plane.js';
import type { ProjectWriterStorage } from './project-writer.js';
import type { JoyCode3DRenderAsset } from './JoyCode3DViewer.js';
import type { SpeechGenerationRequest } from './SpeechGenerationPanel.js';
import type { SpeechSynthesisTiming } from './local-media-client.js';
import type { TimelineMediaPlacement } from './timeline-media-placement.js';
import type { MonitorTransportControls } from './monitor/useMonitorTransportControls.js';
import type { MonitorTextDraftController } from './monitor/MonitorTextInlineEditor.js';

export interface EditorRuntimeState {
  readonly selectedIds: readonly string[];
  readonly playheadUs: number;
  readonly playing: boolean;
}

/** A decoded browser frame kept outside the serializable RenderFrameIR. */
export interface DecodedPreviewFrame {
  readonly node: VideoFrameNode;
  readonly bitmap: ImageDataLike;
}

export interface AnimationGraphFocusRequest {
  readonly objectId: string;
  readonly channel: AnimatablePropertyV1;
  /** Makes repeat requests to an already focused channel observable. */
  readonly token: number;
}

/** Browser localStorage, guarded by the owning project writer capability. */
export interface GuardedBrowserStorage extends ProjectWriterStorage {
  removeItem(key: string): void;
}

/**
 * An action a toast offers, such as Undo. The toast runs it and closes itself.
 */
export interface ToastAction {
  readonly label: string;
  readonly run: () => void;
}

/**
 * Dockview panels receive this typed, writer-gated surface instead of importing
 * the application root. Keeping it in a leaf module prevents panel-to-App
 * cycles that inflate production chunks and makes the ownership boundary
 * explicit.
 */
export interface EditorPanelContextValue {
  readonly storage: GuardedBrowserStorage;
  readonly state: EditorRuntimeState;
  readonly monitorTextDraft?: MonitorTextDraftController;
  /** The dropped-file import in progress, if any (defect 208). */
  readonly droppedImportProgress?: DroppedImportProgressState | undefined;
  /** Missing project media, kept current for dock panels with first-render closures. */
  readonly missingAssetIds: ReadonlySet<string>;
  readonly confirmedMissingAssetIds?: ReadonlySet<string>;
  readonly catalogImageAssets: ReadonlyArray<{ readonly refId: string; readonly label: string }>;
  readonly pasteClipsAtPlayhead: () => void;
  /** Opens the Missing media review from dock-panel relink actions. */
  readonly missingReviewRequested: boolean;
  readonly missingReviewTargetAssetId: string | undefined;
  readonly onMissingReviewRequestHandled: () => void;
  readonly previewVideoFrame: DecodedPreviewFrame | undefined;
  readonly previewVideoFrames?: readonly DecodedPreviewFrame[];
  readonly clipFrameCache: ReadonlyMap<string, ImageDataLike>;
  readonly clipFrameTick: number;
  readonly timelineProject: SpikeProject;
  readonly visualProject: JoyProjectV1;
  /** Playhead held constant while playing and updated immediately on pause/paused seeks. */
  readonly pausedPlayheadUs?: number;
  /** Transient live preview document for slider drags before commit. */
  readonly transientVisualPreview?: JoyProjectV1 | undefined;
  readonly setTransientVisualPreview?: (next: JoyProjectV1 | undefined) => void;
  readonly setTransientAudioPreview?: (next: AudioState | undefined) => void;
  readonly controlPlaneProject: ControlPlaneProjectBinding;
  readonly controlPlaneReady: boolean;
  readonly loadProjectAssetBlob: (
    assetId: string,
    signal?: AbortSignal,
  ) => Promise<Blob | undefined>;
  readonly getProjectWaveformWitness?:
    ((assetId: string) => ProjectWaveformWitness | undefined) | undefined;
  readonly applyOriginalImageFit?: (clipId: string, objectId: string, mode: 'fit' | 'fill') => void;
  readonly editSpeedCurve?: (
    trackId: string,
    clip: VideoClip,
    placement: SpeedCurvePlacement,
    startUs?: number,
  ) => void;
  readonly replaceAuthoredCurveSource?: (
    trackId: string,
    clip: VideoClip,
    assetId: string,
    signal: AbortSignal,
    isCurrent: () => boolean,
  ) => Promise<void>;
  readonly editTool?: TimelineEditTool | undefined;
  readonly setEditTool?: (tool: TimelineEditTool | undefined) => void;
  readonly playback: PlaybackDiagnosticsSnapshot;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly historyEntries: readonly HistoryEntry[];
  readonly dualLensProjection: DualLensProjection;
  readonly lensReveal: LensRevealRequest | undefined;
  readonly revealInFlow: (clipId: string) => void;
  readonly revealOnTimeline: (clipIds: readonly string[]) => void;
  readonly workflowGraph: WorkflowGraphV2 | undefined;
  readonly dispatchGraph: (transaction: GraphTransaction) => void;
  readonly dataLanes: readonly DataLane[] | undefined;
  readonly artifacts: ArtifactStore | undefined;
  readonly dispatchArtifacts: (transaction: ArtifactTransaction) => void;
  readonly togglePlayback: () => void;
  readonly proxyPlayback: boolean;
  readonly onProxyPlaybackChange: (enabled: boolean) => void;
  readonly seek: (timeUs: number, selectedIds?: readonly string[]) => void;
  readonly toggleSelection: (id: string) => void;
  readonly selectClips: (clipIds: readonly string[]) => void;
  readonly clearSelection: () => void;
  /** Restores the default workspace layout and clears saved workspace preferences. */
  readonly resetWorkspace: () => void;
  readonly dispatchTimeline: (transaction: CommandTransaction) => void;
  readonly dispatchMediaPlacement: (
    placements: readonly TimelineMediaPlacement[],
    transaction: CommandTransaction,
  ) => void;
  readonly dispatchTimelineAndProjectAudio: (
    label: string,
    timeline: CommandTransaction,
    visualProject: JoyProjectV1,
    audioState: AudioState,
  ) => void;
  readonly updateVisualProperty: (
    objectId: string,
    key: 'x' | 'y' | 'scaleX' | 'scaleY' | 'rotationDeg' | 'opacity',
    value: number,
  ) => void;
  readonly dispatchProject: (transaction: VisualObjectTransaction) => void;
  readonly replaceVisualProject: (next: JoyProjectV1) => void;
  readonly importProjectFont?:
    ((file: File, objectId: string, stillSelected: () => boolean) => Promise<void>) | undefined;
  readonly replaceVisualProjectAndAudio: (next: JoyProjectV1, audio: AudioState) => void;
  readonly addStickerFromAsset: (asset: {
    readonly assetId: string;
    readonly displayName?: string;
    readonly blob?: Blob;
  }) => Promise<void>;
  readonly addAdjustmentLayer: (targetClipId: string) => void;
  readonly addTreatmentLayer: (
    kind: TreatmentLayerKind,
    targetClipId: string,
    effect?: TreatmentLayerEffectSeed,
  ) => void;
  readonly addCaptionLayer: (language?: 'en-US' | 'fa-IR') => void;
  readonly addHtmlSceneToSelectedClip: (scenePackageId: string) => void;
  readonly makeSeedTitleEditable: (clipId: string) => void;
  readonly addJoyCode3DRender: (asset: JoyCode3DRenderAsset) => Promise<void>;
  readonly stickerTick: number;
  readonly audioState: AudioState;
  readonly setAudioState: (next: AudioState, label?: string) => void;
  readonly transcribe: (documentId: string, language: 'fa-IR' | 'en-US') => Promise<void>;
  readonly trimTranscriptWord: (documentId: string, wordId: string) => Promise<void>;
  readonly canTrimTranscriptWords: (documentId: string) => boolean;
  readonly wordTrimError: string | undefined;
  readonly transcriptionError: string | undefined;
  /** Makes a voice at the CURRENT playhead (a closure would use the playhead of the panel's first render). */
  readonly generateSpeech: (request: SpeechGenerationRequest) => Promise<{
    readonly availability: 'ready' | 'setup-required';
    readonly timing?: SpeechSynthesisTiming;
    readonly insertionStartUs: number;
  }>;
  readonly undo: () => void;
  readonly redo: () => void;
  readonly jumpToHistory: (sequence: number) => void;
  readonly session: EditorSession;
  readonly createTool: FeatureToolId;
  readonly enhanceTool: FeatureToolId;
  readonly onCreateToolChange: (tool: FeatureToolId) => void;
  readonly onEnhanceToolChange: (tool: FeatureToolId) => void;
  readonly activatePanel: (panelId: string) => void;
  readonly animationGraphFocus: AnimationGraphFocusRequest | undefined;
  readonly openAnimationGraph: (objectId: string, channel: AnimatablePropertyV1) => void;
  readonly agentContext: EditorContext;
  readonly joyAgentRunController: JoyAgentRunController;
  readonly joyAgentRunProjectId: string;
  readonly agentPolicy: AgentPolicyPreferences;
  readonly agentPanelCommand: AgentPanelCommand | undefined;
  /** A pending request to show an Inspector tab (Clip > Speed), cleared once applied. */
  readonly inspectorTabRequest: InspectorTabRequest | null;
  readonly onInspectorTabRequestApplied: (serial: number) => void;
  readonly openSubjectMasking?: () => void;
  readonly openCompoundTabs?: readonly {
    readonly panelId: string;
    readonly badge: number;
    readonly compositionId: string;
    readonly instancePath: readonly string[];
  }[];
  readonly openCompoundTimelineTab?: (
    compositionId: string,
    instancePath: readonly string[],
  ) => void;
  readonly creativeBriefOptedIn: boolean;
  readonly creativeBriefRunner: (requestText: string) => Promise<CreativeBriefV1>;
  readonly onCreativeBriefOptIn: () => Promise<void>;
  readonly joyCodeAttachmentChips: JoyCodeAttachmentChips;
  readonly joyCodeAttachmentOwner: JoyCodeAttachmentOwner | undefined;
  readonly initialJoyCodeAttachmentOwner: JoyCodeAttachmentOwner;
  readonly setJoyCodeAttachmentOwner: (owner: JoyCodeAttachmentOwner | undefined) => void;
  readonly pluginHost: ReturnType<typeof createEditorPluginHost>;
  readonly pluginRevision?: number;
  readonly missingMediaTick?: number;
  readonly folderBoundForTimeline?: boolean;
  readonly confirmedSavedRevision?: string | undefined;
  readonly nativeApprovalRequired?: boolean;
  readonly activeAgentRoute?: ActiveAgentConnectionRoute | undefined;
  readonly bumpProjectRevision: () => void;
  readonly bumpPluginRevision: () => void;
  readonly showToast: (
    message: string,
    kind?: 'info' | 'success' | 'error',
    action?: ToastAction,
  ) => void;
  readonly timelineViewport: TimelineViewport;
  readonly onTimelineViewportChange: (next: TimelineViewport) => void;
  readonly timelineTrackFlags: readonly TimelineTrackView[];
  readonly onTimelineTrackFlagsChange: (next: readonly TimelineTrackView[]) => void;
  readonly timelineAutoFit: boolean;
  readonly onTimelineAutoFitChange: (next: boolean) => void;
  /** The timeline snapping switch; it travels in the context so the panel re-renders when it changes. */
  readonly timelineSnapping: boolean;
  readonly onTimelineSnappingChange: (next: boolean) => void;
  readonly activeTimelineCompositionId: string;
  readonly activeTimelineInstancePath: readonly string[];
  readonly onActiveTimelineCompositionChange: (
    compositionId: string,
    instancePath: readonly string[],
  ) => void;
  /** The Monitor's frame, J K L, in and out, loop and timecode controls (T-M10). */
  readonly monitorTransport?: MonitorTransportControls;
  /** Reads the preview audio tap for the Monitor level meter; null until audio starts. */
  readonly readPreviewMeterAnalyser?: () => AnalyserNode | null;
  /** Reads the post-master stereo L/R meter tap (5D-01/5D-02). */
  readonly readMasterMeterSnapshot?: () => AudioPathStereoMeterSnapshot | null;
  /** Resets the post-master stereo meter overload latch only (5D-04). */
  readonly resetMasterMeterOverload?: () => void;
  /** Null is silent; undefined means a currently active lane cannot be measured. */
  readonly readAudioTrackAnalyser?: (
    compositionId: string,
    trackId: string,
  ) => { readonly left: AnalyserNode; readonly right: AnalyserNode } | null | undefined;
  readonly readAudioLaneAnalyser?: (clipId: string) =>
    | {
        readonly left: AnalyserNode;
        readonly right: AnalyserNode;
        readonly position: 'pre-track' | 'post-master';
      }
    | null
    | undefined;
}

// Only the Monitor needs to render again when its header slot moves.
export const MonitorHeaderContext = createContext<HTMLSpanElement | null>(null);
export const MonitorHeaderRefContext = createContext<RefCallback<HTMLSpanElement> | undefined>(
  undefined,
);
export const EditorPanelContext = createContext<EditorPanelContextValue | undefined>(undefined);

/** Prefer the live context value when a dock panel still holds first-render props. */
export function currentMissingMediaReviewRequested(
  contextRequested: boolean | undefined,
  capturedRequested: boolean,
): boolean {
  return contextRequested ?? capturedRequested;
}
