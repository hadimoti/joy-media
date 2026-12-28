import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import './designer-ui-polish.css';
import { downloadBrowserTextFile } from './browser-text-download.js';
import type { TimelineSurfaceAnchors } from './timeline-surface-anchors.js';
import { trimGestureKey } from './timeline-trim-gesture.js';
import { trimSourceAuthority } from './timeline-trim-authority.js';
import { readVideoMaskSourceMap } from './masking.js';
import { monitorCropBridge } from './monitor/monitor-crop-bridge.js';
import { canTrimStill, hasStaticTiming, staticTrimCommands } from './timeline-static-trim.js';
import {
  applyFrameTrim,
  clipRateLabel,
  createCompoundCommand,
  DEFAULT_FREEZE_HOLD_US,
  duplicateClipCommand,
  fitPixelsPerSecond,
  freezeFrameCommand,
  pixelToTime,
  timeToPixel,
  toggleTrackFlag,
  toggleClipReverseCommand,
  trimCommand,
  type TimelineViewport,
} from '@joy-media/timeline-engine';
import {
  buildPrecisionRulerTicks,
  computeAnchoredZoomScrollLeft,
  computeTimelineZoomBounds,
  computeZoomRunwayPaddingPx,
  normalizeWheelDeltaY,
  pixelsPerSecondToSlider,
  resolveAdaptiveRulerConfig,
  sliderToPixelsPerSecond,
  snapPixelToDeviceGrid,
  stepZoomPixelsPerSecond,
  wheelDeltaToZoomFactor,
} from './timeline-ruler-scale.js';
import { CommandError, type CommandTransaction } from '@joy-media/commands';
import {
  atMediaLimit,
  occurrenceTrimAsset,
  resolveOrdinaryTrim,
} from './timeline-feasible-trim.js';
import { resolveRateStretch, type RateStretchResult } from './timeline-rate-stretch.js';
import { editableSpeedPlacement } from './inspector-speed-curve.js';
import { prepareSpeedCurvePlacement } from '@joy-media/project-schema';
import type {
  Clip,
  JoyProjectV1,
  SpikeProject,
  TransitionV1,
  VideoClip,
  VisualObjectV1,
} from '@joy-media/project-schema';
import { frameIndexAtUs, frameStartUs, normalizePlaybackRate } from '@joy-media/project-schema';
import type { VisualObjectTransaction } from '@joy-media/property-system';
import type { TimelineTrackView } from '@joy-media/timeline-engine';
import {
  CaptionsBubbleIcon,
  DrawCurveIcon,
  FitWidthIcon,
  LockIcon,
  UnlockIcon,
  MuteIcon,
  ScissorsIcon,
  SoloIcon,
  SpeakerOnIcon,
  TrashIcon,
  UndoIcon,
  RedoIcon,
  VideoIcon,
  AudioIcon,
  MusicNoteIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  SubjectMaskIcon,
  CropIcon,
  ZoomInIcon,
  ZoomOutIcon,
  MarkerIcon,
  PlusIcon,
  TimelineMarkerIcon,
  CloseIcon,
  SelectIcon,
  LayersIcon,
  ChevronLeftIcon,
  PasteIcon,
  WarningIcon,
  EffectsUiIcon,
  TransitionUiIcon,
} from './icons.js';
import { computeClipEffectFlags, type ClipEffectFlags } from './timeline-clip-effect-flags.js';
import { clipChromeLayout } from './timeline-clip-chrome-layout.js';
import {
  buildClipContextMenu,
  buildTrackHeaderContextMenu,
  buildRulerContextMenu,
  MagnetIcon,
  compileTimelineEditGesture,
  resolveCompoundPreviewEdge,
  type CommandContext,
  type ContextMenuItem,
  type TimelineEditGesture,
} from './commands/timeline-commands.js';
import {
  DEFAULT_SNAP_THRESHOLD_PX,
  collectTimelineSnapAnchors,
  snapTimelineTimeUs,
} from './timeline-snapping.js';
import {
  buildTimelineCutPlan,
  copyTimelineClips,
  getTimelineClipClipboard,
} from './timeline-clip-clipboard.js';
import { TimelineContextMenu } from './TimelineContextMenu.js';
import { VoiceoverRecorder } from './VoiceoverRecorder.js';
import {
  buildTimelineDeletePlan,
  buildTimelineRippleDeletePlan,
} from './delete-timeline-elements.js';
import { ActionOverflowMenu, type ActionOverflowMenuItem } from './ActionOverflowMenu.js';
import { DroppedImportProgress, type DroppedImportProgressState } from './DroppedImportProgress.js';
import { TimelineTrackVisibilityButton } from './TimelineTrackVisibilityButton.js';
import { TimelineRuler, TimelineTracksGrid, useDevicePixelRatio } from './TimelineRuler.js';
import { type TimelineTrackKind } from './timeline-track-kind.js';
import {
  canPlaceTimelineElement,
  buildTimelineTrackReorderTransaction,
  effectiveTrackEnabled,
  nextProfessionalTrackId,
  professionalTrackCode,
  professionalTrackName,
  sortTracksForTimelineDisplay,
  timelineTrackFamily,
  trackFamilyForElement,
  type ProfessionalTrackFamily,
} from './timeline-track-family.js';
import {
  TIMELINE_END_PADDING_PX,
  TIMELINE_TRACK_GUTTER_WIDTH_PX,
  TIMELINE_TRACK_MIN_HEIGHT_PX,
  timelineContentWidthPx,
  timelineEffectiveDurationUs,
  timelineFollowScrollLeft,
  timelineMinWidthStyle,
  timelineOriginStyle,
  timelineTrackRowHeightPx,
} from './timeline-layout.js';
import { TimecodeField } from './TimecodeField.js';
import { monitorFrameRate } from './monitor/monitor-timecode.js';
import { useTimelineMarkerSelection } from './useTimelineMarkerSelection.js';
import type { ArtifactStore, ArtifactTransaction } from '@joy-media/commands';
import type { DataLane } from './data-lanes.js';
import { countLaneItems } from './data-lanes.js';
import { effectiveTrackSolo } from './timeline-track-solo.js';
import { DataLaneDrawer } from './DataLaneDrawer.js';
import { clipNameFromMedia, clipNameWithoutExtension } from './media-label.js';
import {
  buildTimelineMediaImportTransaction,
  snapTimelineDropTimeUs,
  type DroppedFilesTarget,
  type TimelineMediaAsset,
} from './timeline-media-import.js';
import {
  buildTimelineClipGroupMoveTransaction,
  buildTimelineClipInsertTransaction,
  buildTimelineClipMoveTransaction,
  buildTimelineClipReplaceTransaction,
  hasExceededDragThreshold,
  keyboardTrimTimeUs,
  planClipLandings,
  type ClipLanding,
} from './timeline-clip-interaction.js';
import { scopedKeyTable, timelineClipSpaceBehavior } from './keyboard-shortcuts.js';
import {
  TIMELINE_KEY_SCOPE,
  timelineToolKey,
  type TimelineToolKeyAction,
} from './timeline-tool-keys.js';
import {
  LIBRARY_CATALOG_ASSET_ID_PATTERN,
  registerEditorPointerDndRoot,
  resolveSavedCurveReplacementId,
  type EditorPointerDropTarget,
  type EditorPointerDragPayload,
  type EditorPointerMediaAsset,
} from './editor-pointer-dnd.js';
import { isDesktopHost } from './desktop-client.js';
import type {
  LibraryPlacementFence,
  LibraryPlacementResolution,
  LibraryPlacementSurfaceGuard,
  WitnessedLibrarySource,
} from './owned-library-import.js';
import { TimelinePropertyLanes } from './TimelinePropertyLanes.js';
import {
  TimelineCurvesDrawer,
  type TimelineCurvesChannel,
  type TimelineCurvesDrawerMode,
} from './TimelineCurvesDrawer.js';
import { TimelineCaptionsDrawer } from './TimelineCaptionsDrawer.js';
import { TimelineMasterMeter, type TimelineMasterMeterHandle } from './TimelineMasterMeter.js';
import {
  TimelineAudioMixerPopover,
  type MixerTrackDescriptor,
} from './TimelineAudioMixerPopover.js';
import {
  TimelineClipAudioOverlay,
  type ClipAudioOverlayCommit,
} from './TimelineClipAudioOverlay.js';
import { measureStereoBlock } from '@joy-media/audio-core';
import { TimelineElementGlyph, TimelineElementMedia } from './TimelineElementVisual.js';
import { TimelineLinkedAudioStrips } from './TimelineLinkedAudio.js';
import { collectLinkedAudioInputs } from './timeline-linked-audio-source.js';
import type { ProjectWaveformWitness } from './witnessed-waveform.js';
import { EditorPanelContext } from './editor-panel-context.js';
import { buildAudioDetachPlan } from './audio-detach.js';
import { audioStateFromProject } from './timeline-presentation.js';
import {
  decodeTimelineWaveform,
  getCachedWaveformPeaks,
  loadTimelineAssetBlob,
  TimelineMediaCacheScope,
} from './timeline-media-cache.js';
import type { TimelineElementMediaSource } from './timeline-media.js';
import {
  timelineElementKindForClip,
  timelinePresentationKindForClip,
  type TimelineElementKindMap,
  type TimelineElementPresentationKind,
} from './timeline-element-kind.js';
import { readClipObjectMap } from './sticker-bindings.js';
import { TimelineTransitionJunction } from './TimelineTransitionJunction.js';
import {
  CLIP_KIND_DEFAULT_COLORS,
  TimelineTrackColorMenu,
  dominantTrackClipColor,
} from './TimelineTrackColorMenu.js';
import { createTimelineEdgeAutoScrollLoop } from './timeline-edge-autoscroll.js';
import type { TimelineMediaPlacement } from './timeline-media-placement.js';
import type { TimelineTrackLabelColor } from '@joy-media/project-schema';
import {
  hasExceededMarqueeThreshold,
  normalizeTimelineRect,
  timelineRectsIntersect,
  unionTimelineSelection,
  type TimelinePoint,
  type TimelineRect,
} from './timeline-marquee-selection.js';
import {
  buildRippleDeleteGapPlan,
  gapSelectionKey,
  timelineGapsForClips,
  type TimelineGap,
} from './timeline-gaps.js';
import { TimelineGapSlot } from './TimelineGapSlot.js';
import {
  cleanTimelineClipDisplayName,
  clipSupportsSpeedBadge,
  computeClipHeaderVisibility,
  timelineClipGeometryForKind,
} from './timeline-clip-chrome.js';
import './timeline-clip-chrome.css';
import {
  buildStableTimelineTrackDisplay,
  type TimelineTrackDisplayEntry,
} from './timeline-track-display.js';
import { shouldTrackControlActivateOnSpace } from './timeline-runway-state.js';
import './timeline-track-chrome.css';
import { isClipMissing } from './missing-media.js';
import { nextTimelineMarkerLabel } from './timeline-marker-id.js';
import { AgentTimelineOverlay, hasRenderableAgentTimelineOverlay } from './AgentTimelineOverlay.js';
import { AgentPreviewBadge } from './AgentPreviewBadge.js';
import { diffAgentTimeline, type AgentPreviewTimeline } from './agent-timeline-preview.js';
const DRAG_THRESHOLD_PX = 4;
const LazyTimelineAgentWhisper = lazy(() =>
  import('./monitor/MonitorAgentStage.js').then((mod) => ({ default: mod.TimelineAgentWhisper })),
);

/** History entries name a clip by its media name, never by its id. */
/** The outcome of a clip or group move: where every clip lands, or why it is refused. */
type MovePlan =
  | {
      readonly ok: true;
      readonly landings: readonly ClipLanding[];
      readonly transaction: CommandTransaction;
      /** Every clip would land where it already is: nothing to do, and no undo step. */
      readonly unchanged: boolean;
    }
  | { readonly ok: false; readonly message: string };

/** The ghost shown while dragging: the landing spots, and the refusal when the drop would not be accepted. */
interface MovePreview {
  readonly landings: readonly ClipLanding[];
  readonly refusal: string | undefined;
}

function clipHistoryName(
  tracks: readonly { readonly clips: readonly Clip[] }[],
  clipId: string,
  assetDisplayNames: Readonly<Record<string, string>> | undefined,
): string {
  const clip = tracks.flatMap((track) => track.clips).find((item) => item.id === clipId);
  const mediaName =
    clip !== undefined && 'assetId' in clip ? assetDisplayNames?.[clip.assetId] : undefined;
  return clipNameFromMedia(mediaName, 'clip');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function frameDurationUs(frameRate: { readonly num: number; readonly den: number }): number {
  return Math.max(1, Math.round((1_000_000 * frameRate.den) / frameRate.num));
}

type TimelineFrameRate = { readonly num: number; readonly den: number };

/** Nearest exact frame on the rational grid; a time halfway between frames picks the earlier one. */
function nearestFrameIndex(timeUs: number, frameRate: TimelineFrameRate): number {
  const index = frameIndexAtUs(Math.max(0, Math.floor(timeUs)), frameRate);
  const lower = frameStartUs(index, frameRate);
  const upper = frameStartUs(index + 1, frameRate);
  return timeUs - lower <= upper - timeUs ? index : index + 1;
}

/** Whole frames in a pointer distance (EDIT-01 slip and slide move by frames, never microseconds). */
function framesForDurationUs(deltaUs: number, frameRate: TimelineFrameRate): number {
  return Math.round((deltaUs * frameRate.num) / (frameRate.den * 1_000_000));
}

/** Every clip edge on the track sits on an exact frame start. Legacy off-grid rows keep the old commands. */
function trackOnFrameGrid(clips: readonly Clip[], frameRate: TimelineFrameRate): boolean {
  return clips.every((clip) =>
    [clip.startUs, clip.startUs + clip.durationUs].every(
      (edge) => frameStartUs(frameIndexAtUs(edge, frameRate), frameRate) === edge,
    ),
  );
}

/**
 * A rational edit asked for by a pointer gesture: Shift-drag a trim handle to ripple,
 * Alt-drag it to roll the cut, Alt-drag the clip body to slip, Alt+Shift-drag to slide.
 */
export type TimelineClipEditRequest =
  | { readonly kind: 'ripple' | 'roll'; readonly edge: 'start' | 'end'; readonly timeUs: number }
  | { readonly kind: 'slip' | 'slide'; readonly deltaUs: number };

/** Toolbar edit tools that make a plain drag a rational edit (modifier drags work with any tool). */
export type TimelineEditTool = 'ripple' | 'slip' | 'rate-stretch';

function trimGestureMode(
  event: { readonly altKey: boolean; readonly shiftKey: boolean },
  tool?: TimelineEditTool,
) {
  return event.altKey
    ? ('roll' as const)
    : event.shiftKey || tool === 'ripple'
      ? ('ripple' as const)
      : ('trim' as const);
}

function RippleToolIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <path
        d="M3 2v12M6 5h5M6 11h5M10 3l3 2-3 2M10 9l3 2-3 2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      />
    </svg>
  );
}

function SlipToolIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <path
        d="M2 4h12v8H2zM5 8h6M5 8l2-2M5 8l2 2M11 8l-2-2M11 8l-2 2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
    </svg>
  );
}

function RateStretchToolIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <path
        d="M2 3v10M14 3v10M4 8h8M4 8l2-2M4 8l2 2M12 8l-2-2M12 8l-2 2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
    </svg>
  );
}

/** Snap time to composition frames; clamp strictly inside a clip for razor splits. */
function snapSplitUs(
  rawUs: number,
  clipStartUs: number,
  clipDurationUs: number,
  frameUs: number,
  frameRate?: TimelineFrameRate,
): number | undefined {
  const clipEndUs = clipStartUs + clipDurationUs;
  const snapped = frameRate
    ? frameStartUs(nearestFrameIndex(rawUs, frameRate), frameRate)
    : Math.round(rawUs / frameUs) * frameUs;
  const minUs = clipStartUs + frameUs;
  const maxUs = clipEndUs - frameUs;
  if (maxUs < minUs) return undefined;
  if (snapped < minUs || snapped > maxUs) return undefined;
  return snapped;
}

function TimelineGapIndicator({
  trackId,
  gap,
  trackLabel,
  viewport,
  selected,
  locked,
  onSelect,
  onRippleDeleteGap,
}: {
  readonly trackId: string;
  readonly gap: TimelineGap;
  readonly trackLabel: string;
  readonly viewport: TimelineViewport;
  readonly selected: boolean;
  readonly locked?: boolean;
  readonly onSelect: (gapKey: string | undefined) => void;
  readonly onRippleDeleteGap?: (trackId: string, gap: TimelineGap) => void;
}) {
  const leftPx = timeToPixel(gap.startUs, viewport);
  const widthPx = Math.max(4, timeToPixel(gap.endUs, viewport) - leftPx - 2);
  return (
    <TimelineGapSlot
      trackId={trackId}
      trackLabel={trackLabel}
      gap={gap}
      leftPx={leftPx}
      widthPx={widthPx}
      selected={selected}
      {...(locked === undefined ? {} : { locked })}
      onSelect={onSelect}
      {...(onRippleDeleteGap === undefined ? {} : { onRippleDeleteGap })}
    />
  );
}

function stopTrimClick(event: MouseEvent<HTMLButtonElement>): void {
  event.stopPropagation();
}

function formatTrimSeconds(timeUs: number): string {
  const seconds = (timeUs / 1_000_000).toFixed(6).replace(/0+$/u, '').replace(/\.$/u, '');
  return `${seconds}s`;
}

const SCROLL_VIRTUAL_BUCKET_PX = 160;
const SCROLL_IDLE_SETTLE_MS = 120;

let timelineClipRenderCountForTests = 0;

/** Test telemetry for verifying zero `<TimelineClip>` re-renders during playhead scrubs. */
export function readTimelineClipRenderCount(): number {
  return timelineClipRenderCountForTests;
}

export function resetTimelineClipRenderCount(): void {
  timelineClipRenderCountForTests = 0;
}

interface TimelineClipDispatcher {
  readonly readTrimKey: (id: string) => string | undefined;
  readonly getSnapAnchors: () => readonly number[];
  readonly resolveTrim: (
    trackId: string,
    clip: Clip,
    edge: 'start' | 'end',
    timeUs: number,
  ) => number;
  readonly resolveCompoundTrim: (
    trackId: string,
    mode: 'ripple' | 'roll',
    clip: Clip,
    edge: 'start' | 'end',
    timeUs: number,
  ) => number;
  readonly onEditGesture: (
    trackId: string,
    clipId: string,
    request: TimelineClipEditRequest,
  ) => boolean;
  readonly onSelect: (id: string, additive: boolean) => void;
  readonly onMove: (
    trackId: string,
    clipId: string,
    newStartUs: number,
    targetTrackId?: string,
  ) => boolean;
  readonly onTrim: (
    trackId: string,
    clipId: string,
    edge: 'start' | 'end',
    timeUs: number,
  ) => boolean;
  readonly onFrameTrim: (trackId: string, clipId: string, edge: 'start' | 'end') => boolean;
  readonly onContextMenu: (
    trackId: string,
    clipId: string,
    clientX: number,
    clientY: number,
  ) => void;
  readonly onOpenComposition: (compositionId: string, clipId: string) => void;
  readonly onSplitHover: (atUs: number | undefined) => void;
  readonly onSplitAt: (trackId: string, clipId: string, atUs: number) => void;
  readonly snapClipStartUs: (clipId: string, rawStartUs: number) => number;
  readonly onDragMove: (clientX: number, clientY: number) => number | undefined;
  readonly onMovePreview: (
    trackId: string,
    clipId: string,
    newStartUs: number | undefined,
    targetTrackId?: string,
  ) => void;
  readonly onRestoreSelection: () => void;
  readonly onRelinkMissingAsset: (assetId: string) => void;
  readonly onClipAudioOverlayCommit: (edit: ClipAudioOverlayCommit) => void;
  readonly readRateStretchKey: (trackId: string, clipId: string) => string | undefined;
  readonly resolveRateStretch: (
    trackId: string,
    clipId: string,
    edge: 'start' | 'end',
    timeUs: number,
  ) => RateStretchResult | undefined;
  readonly applyRateStretch: (trackId: string, clipId: string, result: RateStretchResult) => void;
}

interface TimelineClipProps {
  readonly trackId: string;
  readonly clip: Clip;
  readonly trimAsset?: JoyProjectV1['assets'][string] | undefined;
  readonly childDurationUs?: number | undefined;
  readonly elementKind: TimelineElementPresentationKind;
  readonly dispatcher: TimelineClipDispatcher;
  readonly canRateStretch?: boolean | undefined;
  readonly rateStretchKey?: string | undefined;
  /** Set when the clip has an effect, a filter or a transition: shows a small icon for each. */
  readonly effectFlags?: ClipEffectFlags | undefined;
  readonly loadAssetBlob?: (assetId: string) => Promise<Blob | undefined>;
  readonly projectWaveform?: ProjectWaveformWitness | undefined;
  readonly cacheScope: TimelineMediaCacheScope;
  readonly displayName?: string;
  /** Set when this clip's file is missing: the file's name, shown in the badge and tooltip (T-R03). */
  readonly missingName?: string | undefined;
  readonly canRelinkMissing?: boolean | undefined;
  readonly selected: boolean;
  readonly isDragOver: boolean;
  readonly maxStartUs: number;
  readonly viewport: TimelineViewport;
  readonly locked: boolean;
  readonly laneIndex: number;
  readonly splitToolActive: boolean;
  readonly frameUs: number;
  readonly snapping?: boolean;
  /** Composition frame rate: snapped trims land on exact rational frame starts. */
  readonly frameRate?: TimelineFrameRate;
  /** Active toolbar edit tool: Ripple makes a plain edge drag ripple; Slip makes a plain body drag slip. */
  readonly editTool?: TimelineEditTool | undefined;
  readonly clipGainDb?: number | undefined;
  readonly clipFadeInUs?: number | undefined;
  readonly clipFadeOutUs?: number | undefined;
  readonly clipMuted?: boolean | undefined;
  readonly hasAudioOverlayCommit?: boolean | undefined;
  readonly compactDensity?: boolean | undefined;
}

function sameProjectWaveformWitness(
  a: ProjectWaveformWitness | undefined,
  b: ProjectWaveformWitness | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return (
    a.expectedHash === b.expectedHash &&
    a.expectedBytes === b.expectedBytes &&
    a.source.projectId === b.source.projectId &&
    a.source.projectAssetId === b.source.projectAssetId &&
    a.source.revision === b.source.revision
  );
}

function areTimelineClipPropsEqual(prev: TimelineClipProps, next: TimelineClipProps): boolean {
  const keys = Object.keys(next) as (keyof TimelineClipProps)[];
  if (Object.keys(prev).length !== keys.length) return false;
  for (const key of keys) {
    if (key === 'projectWaveform') {
      if (!sameProjectWaveformWitness(prev.projectWaveform, next.projectWaveform)) return false;
      continue;
    }
    if (!Object.is(prev[key], next[key])) return false;
  }
  return true;
}

const TimelineClip = memo(function TimelineClip({
  trackId,
  clip,
  trimAsset,
  childDurationUs,
  elementKind,
  dispatcher,
  canRateStretch = false,
  rateStretchKey,
  effectFlags,
  loadAssetBlob,
  projectWaveform,
  cacheScope,
  displayName,
  selected,
  isDragOver,
  maxStartUs,
  viewport,
  locked,
  laneIndex,
  splitToolActive,
  frameUs,
  snapping = true,
  frameRate,
  editTool,
  missingName,
  canRelinkMissing = false,
  clipGainDb = 0,
  clipFadeInUs = 0,
  clipFadeOutUs = 0,
  clipMuted = false,
  hasAudioOverlayCommit = false,
  compactDensity = false,
}: TimelineClipProps) {
  timelineClipRenderCountForTests += 1;
  const readTrimKey = dispatcher.readTrimKey;
  const getSnapAnchors = dispatcher.getSnapAnchors;
  const resolveTrim = useCallback(
    (targetClip: Clip, edge: 'start' | 'end', timeUs: number) =>
      dispatcher.resolveTrim(trackId, targetClip, edge, timeUs),
    [dispatcher, trackId],
  );
  const resolveCompoundTrim = useCallback(
    (mode: 'ripple' | 'roll', targetClip: Clip, edge: 'start' | 'end', timeUs: number) =>
      dispatcher.resolveCompoundTrim(trackId, mode, targetClip, edge, timeUs),
    [dispatcher, trackId],
  );
  const onEditGesture = useCallback(
    (clipId: string, request: TimelineClipEditRequest) =>
      dispatcher.onEditGesture(trackId, clipId, request),
    [dispatcher, trackId],
  );
  const onSelect = dispatcher.onSelect;
  const onMove = useCallback(
    (clipId: string, newStartUs: number, targetTrackId?: string) =>
      dispatcher.onMove(trackId, clipId, newStartUs, targetTrackId),
    [dispatcher, trackId],
  );
  const onTrim = useCallback(
    (clipId: string, edge: 'start' | 'end', timeUs: number) =>
      dispatcher.onTrim(trackId, clipId, edge, timeUs),
    [dispatcher, trackId],
  );
  const onFrameTrim = useCallback(
    (clipId: string, edge: 'start' | 'end') => dispatcher.onFrameTrim(trackId, clipId, edge),
    [dispatcher, trackId],
  );
  const onContextMenu = useCallback(
    (clipId: string, clientX: number, clientY: number) =>
      dispatcher.onContextMenu(trackId, clipId, clientX, clientY),
    [dispatcher, trackId],
  );
  const onOpenComposition = dispatcher.onOpenComposition;
  const onSplitHover = dispatcher.onSplitHover;
  const onSplitAt = useCallback(
    (atUs: number) => dispatcher.onSplitAt(trackId, clip.id, atUs),
    [clip.id, dispatcher, trackId],
  );
  const snapClipStartUs = dispatcher.snapClipStartUs;
  const onDragMove = dispatcher.onDragMove;
  const onMovePreview = useCallback(
    (clipId: string, newStartUs: number | undefined, targetTrackId?: string) =>
      dispatcher.onMovePreview(trackId, clipId, newStartUs, targetTrackId),
    [dispatcher, trackId],
  );
  const onRestoreSelection = dispatcher.onRestoreSelection;
  const onRelinkMissing =
    canRelinkMissing && 'assetId' in clip
      ? () => dispatcher.onRelinkMissingAsset(clip.assetId)
      : undefined;
  const onClipAudioOverlayCommit = hasAudioOverlayCommit
    ? dispatcher.onClipAudioOverlayCommit
    : undefined;
  const mediaSource = useMemo<TimelineElementMediaSource | undefined>(() => {
    if (clip.kind !== 'video') return undefined;
    const sourceDurationUs =
      (trimAsset?.kind === 'video' || trimAsset?.kind === 'audio') &&
      trimAsset.id === clip.assetId &&
      trimAsset.descriptor?.durationUs !== undefined &&
      Number.isSafeInteger(trimAsset.descriptor.durationUs) &&
      trimAsset.descriptor.durationUs > 0
        ? trimAsset.descriptor.durationUs
        : undefined;
    return {
      assetId: clip.assetId,
      mappingClip: clip,
      sourceInUs: clip.sourceInUs,
      durationUs: clip.durationUs,
      ...(sourceDurationUs === undefined ? {} : { sourceDurationUs }),
      ...(clip.playbackRate === undefined ? {} : { playbackRate: clip.playbackRate }),
      ...(clip.reversed === undefined ? {} : { reversed: clip.reversed }),
      ...(clip.timeRemap === undefined ? {} : { timeRemap: clip.timeRemap }),
    };
  }, [clip, trimAsset]);
  const [dragPx, setDragPx] = useState<number | undefined>(undefined);
  const [trimPreview, setTrimPreview] = useState<
    { edge: 'start' | 'end'; timeUs: number; ordinary: boolean; stretchRate?: number } | undefined
  >(undefined);
  const dragRef = useRef<{
    originX: number;
    originY: number;
    moved: boolean;
    pointerId: number;
    clientX: number;
    clientY: number;
    scrollDeltaPx: number;
    cleanupEscape: () => void;
    /** Alt: slip the source; Alt+Shift: slide between neighbours. */
    edit:
      | {
          kind: 'slip' | 'slide';
          authority: string | undefined;
          tool: TimelineEditTool | undefined;
        }
      | undefined;
  } | null>(null);
  const autoScrollFrameRef = useRef<number | undefined>(undefined);
  const suppressClickRef = useRef(false);
  const trimRef = useRef<{
    key: string;
    pointerId: number;
    cleanup: () => void;
    edge: 'start' | 'end';
    originX: number;
    mode: 'trim' | 'ripple' | 'roll' | 'rate-stretch';
    cancel: () => void;
  } | null>(null);
  const lastCompoundOpenAtRef = useRef(0);
  const beginTrim = (event: PointerEvent<HTMLButtonElement>, edge: 'start' | 'end') => {
    event.stopPropagation();
    event.preventDefault();
    if (event.button !== 0 || trimRef.current) return;
    const mode = editTool === 'rate-stretch' ? editTool : trimGestureMode(event, editTool);
    const key =
      mode === 'rate-stretch'
        ? canRateStretch
          ? (rateStretchKey ?? dispatcher.readRateStretchKey(trackId, clip.id))
          : undefined
        : readTrimKey(clip.id);
    if (key === undefined) return;
    const parent = event.currentTarget.parentElement!;
    const pointerId = event.pointerId;
    parent.setPointerCapture(pointerId);
    const cancel = () => {
      trimRef.current?.cleanup();
      trimRef.current = null;
      setTrimPreview(undefined);
      if (parent.hasPointerCapture(pointerId)) parent.releasePointerCapture(pointerId);
    };
    const cancelOnEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (mode !== 'rate-stretch') {
        e.preventDefault();
        e.stopPropagation();
      }
      cancel();
    };
    const owner = parent.ownerDocument;
    owner.addEventListener('keydown', cancelOnEscape, true);
    trimRef.current = {
      edge,
      key,
      pointerId,
      originX: event.clientX,
      mode,
      cancel,
      cleanup: () => owner.removeEventListener('keydown', cancelOnEscape, true),
    };
  };
  useLayoutEffect(() => {
    const trim = trimRef.current;
    if (
      trim?.mode === 'rate-stretch' &&
      (editTool !== 'rate-stretch' ||
        !canRateStretch ||
        trim.key !== (rateStretchKey ?? dispatcher.readRateStretchKey(trackId, clip.id)))
    ) {
      trim.cancel();
    }
  });
  useEffect(
    () => () => {
      trimRef.current?.cleanup();
      dragRef.current?.cleanupEscape();
      if (autoScrollFrameRef.current !== undefined)
        cancelAnimationFrame(autoScrollFrameRef.current);
    },
    [],
  );
  const pxPerUs = viewport.pixelsPerSecond / 1_000_000;
  const clipChromeKind = clip.kind === 'composition' ? 'composition' : elementKind;
  const rateBadge = clipSupportsSpeedBadge(clipChromeKind) ? clipRateLabel(clip) : undefined;

  const splitTimeFromClientX = (clientX: number, target: HTMLElement): number | undefined => {
    const rect = target.getBoundingClientRect();
    const localX = clientX - rect.left;
    const rawUs = clip.startUs + localX / pxPerUs;
    return snapSplitUs(rawUs, clip.startUs, clip.durationUs, frameUs, frameRate);
  };

  const trackIdAtPoint = (clientX: number, clientY: number): string | undefined => {
    const hitTrack = document
      .elementsFromPoint(clientX, clientY)
      .map((element) => element.closest<HTMLElement>('[data-track-id]'))
      .find((element): element is HTMLElement => element?.dataset.trackId !== undefined);
    const fallbackTrack = Array.from(
      document.querySelectorAll<HTMLElement>('[data-track-id]'),
    ).find((element) => {
      const rect = element.getBoundingClientRect();
      return clientY >= rect.top && clientY <= rect.bottom;
    });
    return (hitTrack ?? fallbackTrack)?.dataset.trackId;
  };

  const dropTimeUs = (deltaPx: number): number => {
    const rawUs = clip.startUs + deltaPx / pxPerUs;
    const snapped = snapClipStartUs(clip.id, rawUs);
    return Math.min(maxStartUs, Math.max(0, snapped));
  };

  const stopAutoScroll = () => {
    if (autoScrollFrameRef.current !== undefined) {
      cancelAnimationFrame(autoScrollFrameRef.current);
      autoScrollFrameRef.current = undefined;
    }
  };

  const scheduleAutoScroll = () => {
    if (autoScrollFrameRef.current !== undefined) return;
    const tick = () => {
      autoScrollFrameRef.current = undefined;
      const drag = dragRef.current;
      if (drag === null || !drag.moved) return;
      const scrollDeltaPx = onDragMove(drag.clientX, drag.clientY);
      if (scrollDeltaPx === undefined) return;
      drag.scrollDeltaPx += scrollDeltaPx;
      setDragPx(drag.clientX - drag.originX + drag.scrollDeltaPx);
      autoScrollFrameRef.current = requestAnimationFrame(tick);
    };
    autoScrollFrameRef.current = requestAnimationFrame(tick);
  };

  const trimTimeUs = (
    edge: 'start' | 'end',
    clientX: number,
    originX: number,
    mode: 'trim' | 'ripple' | 'roll' | 'rate-stretch',
  ): number => {
    const deltaUs = (clientX - originX) / pxPerUs;
    const toleranceUs = DEFAULT_SNAP_THRESHOLD_PX / pxPerUs;
    const frameStep = Math.min(clip.durationUs, frameUs > 0 ? frameUs : 33_333);
    const snapAnchors = getSnapAnchors();
    if (edge === 'start') {
      const raw = clip.startUs + deltaUs;
      const snapped = snapTimelineTimeUs({
        rawTimeUs: raw,
        snapping,
        anchorsUs: snapAnchors,
        frameUs: frameStep,
        toleranceUs,
        ...(frameRate === undefined ? {} : { frameRate }),
      });
      const maxStart = clip.startUs + clip.durationUs - frameStep;
      if (mode === 'trim') return resolveTrim(clip, edge, snapped);
      if ((mode === 'ripple' || mode === 'roll') && resolveCompoundTrim !== undefined) {
        return resolveCompoundTrim(mode, clip, edge, snapped);
      }
      return Math.min(maxStart, Math.max(0, snapped));
    }
    const raw = clip.startUs + clip.durationUs + deltaUs;
    const snapped = snapTimelineTimeUs({
      rawTimeUs: raw,
      snapping,
      anchorsUs: snapAnchors,
      frameUs: frameStep,
      toleranceUs,
      ...(frameRate === undefined ? {} : { frameRate }),
    });
    const minEnd = clip.startUs + frameStep;
    if (mode === 'trim') return resolveTrim(clip, edge, snapped);
    if ((mode === 'ripple' || mode === 'roll') && resolveCompoundTrim !== undefined) {
      return resolveCompoundTrim(mode, clip, edge, snapped);
    }
    return Math.max(minEnd, snapped);
  };

  const openComposition = () => {
    if (clip.kind !== 'composition') return;
    // Mouse down on the second click is more reliable than the browser's
    // synthetic dblclick event when a timeline clip is also pointer-captured
    // for drag gestures. The timestamp keeps the subsequent dblclick event
    // idempotent.
    const now = Date.now();
    if (now - lastCompoundOpenAtRef.current < 500) return;
    lastCompoundOpenAtRef.current = now;
    onOpenComposition?.(clip.compositionId, clip.id);
  };

  const ordinaryTrimPreview = trimPreview?.ordinary === true ? trimPreview : undefined;
  const stretchPreview = trimPreview?.stretchRate;
  const trimAtCurrent =
    ordinaryTrimPreview !== undefined &&
    ordinaryTrimPreview.timeUs ===
      (ordinaryTrimPreview.edge === 'start' ? clip.startUs : clip.startUs + clip.durationUs);
  const displayStartUs =
    trimPreview?.edge === 'start'
      ? trimPreview.timeUs
      : dragPx !== undefined
        ? dropTimeUs(dragPx)
        : clip.startUs;
  const displayDurationUs =
    trimPreview === undefined
      ? clip.durationUs
      : trimPreview.edge === 'start'
        ? clip.startUs + clip.durationUs - trimPreview.timeUs
        : trimPreview.timeUs - clip.startUs;

  const widthPx = Math.max(8, displayDurationUs * pxPerUs);
  /** Half-gap between adjacent clips; start edge stays flush with timeToPixel. */
  const gapPx = 1;
  const layoutWidthPx = Math.max(6, widthPx - gapPx);
  // The clip's name is its file name without the extension; ids are never shown.
  const label = cleanTimelineClipDisplayName(clipNameWithoutExtension(displayName ?? ''), 'Clip');
  const baseClipGeometry = timelineClipGeometryForKind(
    clip.kind === 'composition' ? 'composition' : elementKind,
  );
  const clipGeometry = compactDensity
    ? {
        ...baseClipGeometry,
        heightPx: Math.max(20, Math.round(baseClipGeometry.heightPx * 0.5)),
        previewMode: 'none' as const,
      }
    : baseClipGeometry;
  const flagCount =
    (effectFlags?.effects === true ? 1 : 0) + (effectFlags?.transition === true ? 1 : 0);
  const headerVisibility = computeClipHeaderVisibility(layoutWidthPx, {
    flagCount,
    hasBadge: rateBadge !== undefined,
  });
  const durationLabel = `${(displayDurationUs / 1_000_000).toFixed(1)}s`;
  const startLabel =
    ordinaryTrimPreview || stretchPreview !== undefined
      ? formatTrimSeconds(displayStartUs)
      : `${(clip.startUs / 1_000_000).toFixed(1)}s`;
  const endLabel =
    ordinaryTrimPreview || stretchPreview !== undefined
      ? formatTrimSeconds(displayStartUs + displayDurationUs)
      : `${((clip.startUs + clip.durationUs) / 1_000_000).toFixed(1)}s`;
  // Parts drop in order as the clip shrinks (length, effect icons, speed badge): never cut in half.
  const chromeLayout = clipChromeLayout(layoutWidthPx, {
    flagCount: (effectFlags?.effects === true ? 1 : 0) + (effectFlags?.transition === true ? 1 : 0),
    hasBadge: rateBadge !== undefined,
  });
  const showChrome = chromeLayout.chrome;
  const showDuration = chromeLayout.duration;
  const kindClass =
    clip.kind === 'composition' ? 'timeline-clip--comp' : `timeline-clip--${elementKind}`;
  const laneClass = `timeline-clip--lane-${Math.min(laneIndex, 3)}`;

  const atStartLimit =
    !canRateStretch &&
    frameRate !== undefined &&
    atMediaLimit(
      clip,
      trimAsset,
      'start',
      ordinaryTrimPreview?.edge === 'start' ? ordinaryTrimPreview.timeUs : clip.startUs,
      frameRate,
      snapping,
      childDurationUs,
    );
  const atEndLimit =
    !canRateStretch &&
    frameRate !== undefined &&
    atMediaLimit(
      clip,
      trimAsset,
      'end',
      ordinaryTrimPreview?.edge === 'end'
        ? ordinaryTrimPreview.timeUs
        : clip.startUs + clip.durationUs,
      frameRate,
      snapping,
      childDurationUs,
    );

  const clipElement = (
    <div
      role="button"
      tabIndex={0}
      className={`timeline-clip ${kindClass} ${laneClass}${dragPx !== undefined || (trimPreview !== undefined && !trimAtCurrent) ? ' dragging' : ''}${isDragOver ? ' is-drag-over' : ''}${missingName !== undefined ? ' is-missing' : ''}`}
      aria-pressed={selected}
      aria-label={`${label}, ${durationLabel}, ${startLabel}–${endLabel}${missingName !== undefined ? ', media missing' : ''}`}
      aria-roledescription="timeline clip"
      data-rate-stretch={canRateStretch ? true : undefined}
      // Defect 209: Chromium could start a native HTML5 drag (arrow with a small '+') when a
      // press-and-hold selected the clip text. That cancelled the pointer stream mid-gesture.
      draggable={false}
      onDragStart={(event) => event.preventDefault()}
      data-clip-id={clip.id}
      data-asset-id={'assetId' in clip ? clip.assetId : undefined}
      data-start-us={clip.startUs}
      data-editor-pointer-dnd-target="timeline-clip"
      data-element-kind={elementKind}
      data-clip-chrome-v116="true"
      data-clip-height-px={clipGeometry.heightPx}
      data-preview-mode={clipGeometry.previewMode}
      title={
        missingName !== undefined
          ? `Media is missing: ${missingName}.`
          : `${label} · ${startLabel}–${endLabel}${clip.kind === 'composition' ? ' · Double-click to edit the merged timeline' : ''}`
      }
      style={{
        left: `${timeToPixel(displayStartUs, viewport)}px`,
        width: `${layoutWidthPx}px`,
        ['--joy-clip-height' as string]: `${clipGeometry.heightPx}px`,
        ['--joy-clip-header-height' as string]: `${clipGeometry.headerHeightPx}px`,
      }}
      onClick={(event) => {
        // A cancelled drag can emit a trailing physical click. Semantic activation
        // has detail 0 and must not disarm that protection.
        if (suppressClickRef.current && event.detail !== 0) {
          suppressClickRef.current = false;
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        // Selection can remount Dockview between physical clicks. Preserve the
        // browser's second-click intent without treating one click on a member
        // of a multi-selection as an accidental "open composition" action.
        if (clip.kind === 'composition' && !splitToolActive && event.detail >= 2) {
          event.preventDefault();
          event.stopPropagation();
          openComposition();
          return;
        }
        if (splitToolActive) {
          const atUs = splitTimeFromClientX(event.clientX, event.currentTarget as HTMLElement);
          if (atUs !== undefined) {
            onSplitAt(atUs);
          }
          return;
        }
        if (dragRef.current?.moved !== true && trimRef.current === null) {
          onSelect(clip.id, event.metaKey || event.ctrlKey || event.shiftKey);
        }
        dragRef.current = null;
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        const spaceBehavior = timelineClipSpaceBehavior(
          event.key,
          selected,
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey,
        );
        if (spaceBehavior === 'bubble' || spaceBehavior === 'native') return;
        if (spaceBehavior === 'select') {
          event.preventDefault();
          onSelect(clip.id, event.metaKey || event.ctrlKey || event.shiftKey);
          return;
        }
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          onContextMenu(clip.id, rect.left + 12, rect.top + 12);
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        // Context actions should apply to the item under the pointer. Preserve
        // an existing selection only when this clip is already a member of it.
        if (!selected) onSelect(clip.id, false);
        onContextMenu(clip.id, event.clientX, event.clientY);
      }}
      onDoubleClick={(event) => {
        if (clip.kind !== 'composition') return;
        event.preventDefault();
        event.stopPropagation();
        openComposition();
      }}
      onMouseDown={(event) => {
        if (clip.kind !== 'composition' || event.detail < 2) return;
        event.preventDefault();
        event.stopPropagation();
        openComposition();
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || locked) return;
        suppressClickRef.current = false;
        if ((event.target as HTMLElement).dataset.trimEdge) return;
        if (splitToolActive) {
          event.preventDefault();
          return;
        }
        const edit =
          onEditGesture !== undefined && (event.altKey || editTool === 'slip')
            ? {
                kind: event.altKey && event.shiftKey ? ('slide' as const) : ('slip' as const),
                authority: readTrimKey(clip.id),
                tool: editTool,
              }
            : undefined;
        // A drag starts before the browser emits click. Select an unselected
        // item now so the drag moves exactly the item the user grabbed rather
        // than the prior selection. Modifier-click remains additive/toggle on
        // the subsequent click event.
        // Composition clips use their click stream to detect a resilient
        // double-click. Calling onSelect here as well would make one physical
        // click look like two clicks after Dockview remounts the clip.
        if (
          clip.kind !== 'composition' &&
          !selected &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey
        ) {
          onSelect(clip.id, false);
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        const pointerId = event.pointerId;
        const element = event.currentTarget;
        const onEscape = (keyEvent: KeyboardEvent) => {
          const drag = dragRef.current;
          if (keyEvent.key !== 'Escape' || drag?.pointerId !== pointerId || !drag.moved) return;
          keyEvent.preventDefault();
          keyEvent.stopPropagation();
          drag.cleanupEscape();
          dragRef.current = null;
          stopAutoScroll();
          setDragPx(undefined);
          setTrimPreview(undefined);
          onMovePreview(clip.id, undefined);
          onRestoreSelection();
          suppressClickRef.current = true;
          if (element.hasPointerCapture(pointerId)) element.releasePointerCapture(pointerId);
        };
        document.addEventListener('keydown', onEscape, true);
        dragRef.current = {
          originX: event.clientX,
          originY: event.clientY,
          moved: false,
          pointerId,
          clientX: event.clientX,
          clientY: event.clientY,
          scrollDeltaPx: 0,
          cleanupEscape: () => document.removeEventListener('keydown', onEscape, true),
          edit,
        };
      }}
      onPointerMove={(event) => {
        if (splitToolActive) {
          const atUs = splitTimeFromClientX(event.clientX, event.currentTarget);
          onSplitHover(atUs);
          return;
        }
        const trim = trimRef.current;
        if (trim !== null) {
          if (trim.pointerId !== event.pointerId) return;
          if (trim.mode === 'rate-stretch') {
            if (!canRateStretch || trim.key !== dispatcher.readRateStretchKey(trackId, clip.id)) {
              trim.cancel();
              return;
            }
            const requestedUs = trimTimeUs(trim.edge, event.clientX, trim.originX, 'rate-stretch');
            const next = dispatcher.resolveRateStretch(trackId, clip.id, trim.edge, requestedUs);
            if (!next || event.clientX === trim.originX) {
              setTrimPreview(undefined);
              return;
            }
            const { startUs, placement } = next;
            const timeUs = trim.edge === 'start' ? startUs : startUs + placement.durationUs;
            setTrimPreview((previous) => {
              if (
                previous?.edge === trim.edge &&
                previous.timeUs === timeUs &&
                previous.stretchRate !== undefined
              )
                return previous;
              const curve = prepareSpeedCurvePlacement(placement);
              const stretchRate =
                (curve.progressAtUs(placement.durationUs) - curve.progressAtUs(0)) /
                placement.durationUs;
              return { edge: trim.edge, timeUs, ordinary: false, stretchRate };
            });
            return;
          }
          const ordinary = trim.mode === 'trim';
          const timeUs = trimTimeUs(trim.edge, event.clientX, trim.originX, trim.mode);
          setTrimPreview((previous) =>
            previous?.edge === trim.edge &&
            previous.timeUs === timeUs &&
            previous.ordinary === ordinary
              ? previous
              : { edge: trim.edge, timeUs, ordinary },
          );
          return;
        }
        const drag = dragRef.current;
        if (drag === null) return;
        if (drag.edit !== undefined && drag.pointerId !== event.pointerId) return;
        const deltaPx = event.clientX - drag.originX;
        if (hasExceededDragThreshold(deltaPx, event.clientY - drag.originY, DRAG_THRESHOLD_PX))
          drag.moved = true;
        // Slip and slide show no move ghost: the clip keeps its place until the edit lands.
        if (drag.moved && drag.edit !== undefined) return;
        if (drag.moved) {
          drag.clientX = event.clientX;
          drag.clientY = event.clientY;
          const scrollDeltaPx = onDragMove(event.clientX, event.clientY);
          if (scrollDeltaPx !== undefined) {
            drag.scrollDeltaPx += scrollDeltaPx;
            scheduleAutoScroll();
          } else {
            stopAutoScroll();
          }
          setDragPx(deltaPx + drag.scrollDeltaPx);
          onMovePreview(
            clip.id,
            dropTimeUs(deltaPx + drag.scrollDeltaPx),
            trackIdAtPoint(event.clientX, event.clientY),
          );
        }
      }}
      onPointerUp={(event) => {
        // Always release capture, including ordinary clicks and trim gestures.
        // Leaving a completed click captured can stop the browser from
        // synthesising the following click/dblclick on the same clip.
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        const trim = trimRef.current;
        if (trim !== null) {
          if (trim.pointerId !== event.pointerId) return;
          trim.cleanup();
          trimRef.current = null;
          setTrimPreview(undefined);
          if (locked) return;
          if (trim.mode === 'rate-stretch') {
            if (
              !canRateStretch ||
              editTool !== 'rate-stretch' ||
              trim.key !== dispatcher.readRateStretchKey(trackId, clip.id) ||
              event.clientX === trim.originX
            )
              return;
            const requestedUs = trimTimeUs(trim.edge, event.clientX, trim.originX, 'rate-stretch');
            const result = dispatcher.resolveRateStretch(trackId, clip.id, trim.edge, requestedUs);
            if (result) dispatcher.applyRateStretch(trackId, clip.id, result);
            return;
          }
          if (editTool === 'rate-stretch' || trim.key !== readTrimKey(clip.id)) return;
          const timeUs = trimTimeUs(trim.edge, event.clientX, trim.originX, trim.mode);
          if (trim.mode !== 'trim' && onEditGesture !== undefined) {
            onEditGesture(clip.id, { kind: trim.mode, edge: trim.edge, timeUs });
          } else {
            const current = trim.edge === 'start' ? clip.startUs : clip.startUs + clip.durationUs;
            if (timeUs !== current) onTrim(clip.id, trim.edge, timeUs);
          }
          return;
        }
        const drag = dragRef.current;
        if (drag?.edit !== undefined && drag.pointerId !== event.pointerId) return;
        drag?.cleanupEscape();
        stopAutoScroll();
        setDragPx(undefined);
        if (drag === null || !drag.moved) return;
        if (drag.edit !== undefined) {
          if (
            locked ||
            splitToolActive ||
            drag.edit.tool !== editTool ||
            drag.edit.authority === undefined ||
            drag.edit.authority !== readTrimKey(clip.id)
          )
            return;
          onEditGesture?.(clip.id, {
            kind: drag.edit.kind,
            deltaUs: (event.clientX - drag.originX + drag.scrollDeltaPx) / pxPerUs,
          });
          return;
        }
        const targetTrackId = trackIdAtPoint(event.clientX, event.clientY);
        onMovePreview(clip.id, undefined);
        onMove(
          clip.id,
          dropTimeUs(event.clientX - drag.originX + drag.scrollDeltaPx),
          targetTrackId,
        );
      }}
      onPointerCancel={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        onMovePreview(clip.id, undefined);
        dragRef.current?.cleanupEscape();
        stopAutoScroll();
        setDragPx(undefined);
        setTrimPreview(undefined);
        dragRef.current = null;
        trimRef.current?.cleanup();
        trimRef.current = null;
      }}
      onLostPointerCapture={(event) => {
        const trim = trimRef.current;
        if (trim && trim.pointerId === event.pointerId) {
          trim.cleanup();
          trimRef.current = null;
          setTrimPreview(undefined);
        }
      }}
    >
      {!locked && (editTool !== 'rate-stretch' || canRateStretch) && (
        <>
          <button
            type="button"
            className="timeline-clip-trim timeline-clip-trim-start"
            data-trim-edge="start"
            data-source-limit={atStartLimit || undefined}
            aria-label={`${canRateStretch ? 'Stretch' : 'Trim'} start of ${label}`}
            aria-keyshortcuts="ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight Alt+ArrowRight"
            title={
              canRateStretch
                ? 'Rate Stretch · Arrow keys move the edge'
                : `Trim start · Arrow keys nudge 0.1s; Shift nudges 1s; Alt+Right trims one frame inward${atStartLimit ? ' · Source limit reached' : ''}`
            }
            onPointerDown={(event) => beginTrim(event, 'start')}
            onClick={stopTrimClick}
            onKeyDown={(event) => {
              if (event.altKey) {
                if (
                  event.key === 'ArrowRight' &&
                  !event.shiftKey &&
                  !event.ctrlKey &&
                  !event.metaKey
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  onFrameTrim(clip.id, 'start');
                }
                return;
              }
              const timeUs = keyboardTrimTimeUs({
                clip,
                edge: 'start',
                key: event.key,
                shiftKey: event.shiftKey,
                timelineDurationUs: maxStartUs + clip.durationUs,
                minimumDurationUs: 0,
              });
              if (timeUs === undefined) return;
              event.preventDefault();
              event.stopPropagation();
              if (!canRateStretch && resolveTrim(clip, 'start', timeUs) === clip.startUs) return;
              onTrim(clip.id, 'start', timeUs);
            }}
          />
          <button
            type="button"
            className="timeline-clip-trim timeline-clip-trim-end"
            data-trim-edge="end"
            data-source-limit={atEndLimit || undefined}
            aria-label={`${canRateStretch ? 'Stretch' : 'Trim'} end of ${label}`}
            aria-keyshortcuts="ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight Alt+ArrowLeft"
            title={
              canRateStretch
                ? 'Rate Stretch · Arrow keys move the edge'
                : `Trim end · Arrow keys nudge 0.1s; Shift nudges 1s; Alt+Left trims one frame inward${atEndLimit ? ' · Source limit reached' : ''}`
            }
            onPointerDown={(event) => beginTrim(event, 'end')}
            onClick={stopTrimClick}
            onKeyDown={(event) => {
              if (event.altKey) {
                if (
                  event.key === 'ArrowLeft' &&
                  !event.shiftKey &&
                  !event.ctrlKey &&
                  !event.metaKey
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  onFrameTrim(clip.id, 'end');
                }
                return;
              }
              const timeUs = keyboardTrimTimeUs({
                clip,
                edge: 'end',
                key: event.key,
                shiftKey: event.shiftKey,
                timelineDurationUs: maxStartUs + clip.durationUs,
                minimumDurationUs: 0,
              });
              if (timeUs === undefined) return;
              event.preventDefault();
              event.stopPropagation();
              if (
                !canRateStretch &&
                resolveTrim(clip, 'end', timeUs) === clip.startUs + clip.durationUs
              )
                return;
              onTrim(clip.id, 'end', timeUs);
            }}
          />
        </>
      )}
      {!compactDensity && (
        <TimelineElementMedia
          cacheScope={cacheScope}
          kind={elementKind}
          widthPx={layoutWidthPx}
          pixelsPerSecond={viewport.pixelsPerSecond}
          {...(mediaSource === undefined ? {} : { media: mediaSource })}
          {...(loadAssetBlob === undefined ? {} : { loadAssetBlob })}
          projectWaveform={projectWaveform}
          {...(elementKind === 'audio'
            ? { waveformRenderer: 'canvas' as const, muted: clipMuted }
            : {})}
        />
      )}
      {elementKind === 'audio' && onClipAudioOverlayCommit !== undefined && (
        <TimelineClipAudioOverlay
          clipId={clip.id}
          clipLabel={label}
          clipDurationUs={displayDurationUs}
          clipWidthPx={layoutWidthPx}
          gainDb={clipGainDb}
          fadeInUs={clipFadeInUs}
          fadeOutUs={clipFadeOutUs}
          locked={locked}
          onCommit={onClipAudioOverlayCommit}
        />
      )}
      {showChrome && (
        <span className="timeline-clip-chrome">
          <span className="timeline-clip-icon" aria-hidden="true">
            <TimelineElementGlyph kind={elementKind} />
          </span>
          <span
            className={
              headerVisibility.showName
                ? 'timeline-clip-label timeline-clip-name-sticky'
                : 'timeline-clip-label'
            }
            data-clip-sticky-name={headerVisibility.showName ? 'true' : 'false'}
            hidden={!headerVisibility.showName}
          >
            {label}
          </span>
          {showDuration && headerVisibility.showDuration && (
            <span className="timeline-clip-duration">{durationLabel}</span>
          )}
          {chromeLayout.flags && headerVisibility.showFlags && effectFlags?.effects === true && (
            <span
              className="timeline-clip-flag timeline-clip-flag--effects"
              title="Has effects or filters"
              data-clip-flag="effects"
            >
              <EffectsUiIcon />
            </span>
          )}
          {chromeLayout.flags && headerVisibility.showFlags && effectFlags?.transition === true && (
            <span
              className="timeline-clip-flag timeline-clip-flag--transition"
              title="Has a transition"
              data-clip-flag="transition"
            >
              <TransitionUiIcon />
            </span>
          )}
          {chromeLayout.badge && headerVisibility.showBadge && rateBadge !== undefined && (
            <span className="timeline-clip-badge">{rateBadge}</span>
          )}
        </span>
      )}
      {!showChrome && (
        <span className="timeline-clip-icon timeline-clip-icon--compact" aria-hidden="true">
          <TimelineElementGlyph kind={elementKind} />
        </span>
      )}
      {missingName !== undefined && (onRelinkMissing === undefined || !('assetId' in clip)) && (
        <span className="timeline-clip-missing-badge" aria-hidden="true">
          !
        </span>
      )}
    </div>
  );
  return (
    <>
      {clipElement}
      {ordinaryTrimPreview && (
        <span
          className="timeline-clip-trim-tooltip"
          role="tooltip"
          dir="ltr"
          data-trim-preview-edge={ordinaryTrimPreview.edge}
          style={{ left: `${timeToPixel(ordinaryTrimPreview.timeUs, viewport)}px` }}
        >
          {`Trim ${ordinaryTrimPreview.edge} at ${formatTrimSeconds(ordinaryTrimPreview.timeUs)}${trimAtCurrent ? ' · No change' : ''}`}
        </span>
      )}
      {stretchPreview !== undefined && trimPreview && (
        <span
          className="timeline-clip-trim-tooltip timeline-clip-stretch-tooltip"
          role="tooltip"
          dir="ltr"
          data-trim-preview-edge={trimPreview.edge}
          style={{ left: `${timeToPixel(trimPreview.timeUs, viewport)}px` }}
        >
          {`${stretchPreview.toFixed(2)}× · ${(displayDurationUs / 1_000_000).toFixed(2)}s`}
        </span>
      )}
      {missingName !== undefined && onRelinkMissing !== undefined && 'assetId' in clip && (
        <button
          type="button"
          className="timeline-clip-relink"
          data-relink-asset-id={clip.assetId}
          aria-label={`Relink ${missingName}`}
          title={`Relink ${missingName}`}
          style={{
            left: `${timeToPixel(displayStartUs, viewport) + Math.max(0, layoutWidthPx - 52)}px`,
            // Reserve the trim edge when space permits. Center the action on tighter clips.
            translate: `max(-${Math.max(0, (layoutWidthPx - 52) / 2)}px, calc(-0.45rem - 1px))`,
            width: `${Math.min(layoutWidthPx, 52)}px`,
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onRelinkMissing();
          }}
        >
          Relink
        </button>
      )}
    </>
  );
}, areTimelineClipPropsEqual);

export const JOY_MEDIA_ASSET_DND = 'application/x-joy-media-asset';

function TimelineRunway({
  family,
  laneWidthPx,
  onDrop,
  onFilesDrop,
  onActivate,
}: {
  readonly family: 'visual' | 'audio';
  readonly laneWidthPx: number;
  readonly onDrop: (
    asset: {
      assetId: string;
      kind: string;
      displayName?: string;
      descriptor?: { durationUs?: number };
    },
    clientX: number,
    rect: DOMRect,
  ) => void;
  readonly onFilesDrop: (files: readonly File[], clientX: number, rect: DOMRect) => void;
  readonly onActivate: () => void;
}) {
  const [dragActive, setDragActive] = useState(false);
  return (
    <div
      className={`timeline-track timeline-runway timeline-runway--${family}`}
      data-track-family={family}
      data-runway-quiet="true"
      data-runway-drag-active={dragActive ? 'true' : 'false'}
      role="button"
      tabIndex={0}
      aria-label={`${family === 'audio' ? 'Audio' : 'Visual'} runway. Open media library to add a layer.`}
      aria-keyshortcuts="Enter Space"
      onClick={onActivate}
      onKeyDown={(event) => {
        if (event.key === ' ') {
          if (!shouldTrackControlActivateOnSpace(event.currentTarget, event.nativeEvent)) return;
          event.preventDefault();
          onActivate();
          return;
        }
        if (event.key !== 'Enter') return;
        event.preventDefault();
        onActivate();
      }}
      onDragEnter={(event) => {
        if (
          event.dataTransfer.types.includes('Files') ||
          event.dataTransfer.types.includes(JOY_MEDIA_ASSET_DND)
        ) {
          setDragActive(true);
        }
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragActive(false);
        }
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = 'copy';
          if (!dragActive) setDragActive(true);
          return;
        }
        if (!event.dataTransfer.types.includes(JOY_MEDIA_ASSET_DND)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        if (!dragActive) setDragActive(true);
      }}
      onDrop={(event) => {
        setDragActive(false);
        if (event.dataTransfer.types.includes('Files') || event.dataTransfer.files.length > 0) {
          event.preventDefault();
          event.stopPropagation();
          const canvas = event.currentTarget.querySelector('.timeline-runway-canvas');
          onFilesDrop(
            Array.from(event.dataTransfer.files),
            event.clientX,
            canvas?.getBoundingClientRect() ?? event.currentTarget.getBoundingClientRect(),
          );
          return;
        }
        const raw = event.dataTransfer.getData(JOY_MEDIA_ASSET_DND);
        if (!raw) return;
        event.preventDefault();
        try {
          const asset = JSON.parse(raw) as {
            assetId: string;
            kind: string;
            displayName?: string;
            descriptor?: { durationUs?: number };
          };
          if ((asset.kind === 'audio' ? 'audio' : 'visual') !== family) return;
          onDrop(asset, event.clientX, event.currentTarget.getBoundingClientRect());
        } catch {
          // Ignore malformed drag payloads.
        }
      }}
    >
      <div className="timeline-track-header timeline-runway-header" aria-hidden="true" />
      <span
        className="timeline-lane timeline-runway-canvas"
        data-editor-pointer-dnd-target="timeline-runway"
        style={{ minWidth: `${laneWidthPx}px` }}
      >
        {dragActive ? `Drop to create a new ${family} layer` : null}
      </span>
    </div>
  );
}

interface TimelineFileDropIndicator {
  readonly timeUs: number;
  readonly trackId?: string;
  readonly newTrack: boolean;
}

function safeAssetDuration(asset: {
  readonly descriptor?: { readonly durationUs?: number };
}): number {
  const durationUs = asset.descriptor?.durationUs;
  return durationUs !== undefined && Number.isSafeInteger(durationUs) && durationUs > 0
    ? durationUs
    : 5_000_000;
}

function pointerTimelineDropRect(target: EditorPointerDropTarget): DOMRect {
  const lane =
    target.kind === 'timeline-clip' || target.kind === 'timeline-cut'
      ? target.element.closest<HTMLElement>('.timeline-lane')
      : null;
  return (lane ?? target.element).getBoundingClientRect();
}

/** Explicit owner for one selected picker batch, never a render lifetime. */
export interface TimelinePickerBatch {
  readonly current: () => boolean;
  readonly importFile: (file: File, index: number) => Promise<TimelineMediaAsset>;
  readonly place: (assets: readonly TimelineMediaAsset[]) => void;
  readonly cancel: () => void;
  readonly finish: () => void;
}

const EMPTY_ELEMENT_KINDS: TimelineElementKindMap = Object.freeze({});
const EMPTY_TRANSITIONS: readonly TransitionV1[] = Object.freeze([]);
const EMPTY_MARKERS: readonly {
  readonly id: string;
  readonly timeUs: number;
  readonly label: string;
}[] = Object.freeze([]);

export function TimelinePanel({
  project,
  elementKinds = EMPTY_ELEMENT_KINDS,
  transitions = EMPTY_TRANSITIONS,
  playheadUs,
  playing,
  selectedIds,
  markers = EMPTY_MARKERS,
  viewport,
  onViewportChange,
  autoFit,
  onAutoFitChange,
  onTogglePlayback: _onTogglePlayback,
  onSeek,
  onSelectClips,
  onToggleSelection,
  onClearSelection,
  onDispatch,
  onAddMarker,
  onRemoveMarker,
  onEffectDrop,
  onTransitionDrop,
  onRevealInFlow,
  dataLanes,
  artifacts,
  onDispatchArtifacts,
  onOpenAssetLibrary,
  onImportMedia,
  onBeginMediaImport,
  onImportFiles,
  droppedImportProgress,
  onCancelDroppedImport,
  onMediaPlaced,
  onMediaPlacement,
  folderProjectBound = false,
  onResolveLibraryAssetForPlacement,
  onReplaceAuthoredCurveSource,
  onResolveHtmlDraggedAssetForPlacement,
  onPasteClips,
  visualProject,
  assetDisplayNames,
  missingAssetIds,
  confirmedMissingAssetIds,
  onRelinkMissing,
  showToast,
  projectRevisionId,
  onEditGesture,
  trackFlags: trackFlagsProp,
  onTrackFlagsChange,
  activeCompositionId: activeCompositionIdProp,
  activeInstancePath: activeInstancePathProp,
  onActiveCompositionChange,
  selectedObject,
  onPropertyDispatch,
  trackLabelColors,
  editTool: editToolProp,
  onEditToolChange,
  snapping: snappingProp = true,
  onSnappingChange,
  agentPreview,
  agentPreviewSurfaceVisible = true,
  surfaceAnchors,
  onAgentPreviewRendered,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
  onOpenSubjectMasking,
}: {
  readonly project: SpikeProject;
  readonly editTool?: TimelineEditTool | undefined;
  readonly onEditToolChange?: (tool: TimelineEditTool | undefined) => void;
  readonly snapping?: boolean;
  readonly onSnappingChange?: (snapping: boolean) => void;
  /** Durable clip presentation kinds from the paired creative project. */
  readonly elementKinds?: TimelineElementKindMap;
  readonly transitions?: readonly TransitionV1[];
  readonly playheadUs: number;
  readonly playing: boolean;
  readonly selectedIds: readonly string[];
  readonly viewport: TimelineViewport;
  readonly onViewportChange: (next: TimelineViewport) => void;
  readonly autoFit: boolean;
  readonly onAutoFitChange: (next: boolean) => void;
  readonly markers?: readonly {
    readonly id: string;
    readonly timeUs: number;
    readonly label: string;
  }[];
  readonly onTogglePlayback: () => void;
  readonly onSeek: (timeUs: number) => void;
  /** Replaces selection atomically. Required for normal click and marquee semantics. */
  readonly onSelectClips?: (ids: readonly string[]) => void;
  readonly onToggleSelection: (id: string) => void;
  readonly onClearSelection: () => void;
  readonly onDispatch: (transaction: CommandTransaction) => void;
  readonly onAddMarker?: (timeUs: number, label: string) => void;
  readonly onRemoveMarker?: (id: string) => void;
  readonly onEffectDrop?: (effectId: string, clipId: string, trackId: string) => void;
  readonly onTransitionDrop?: (
    transitionId: string,
    leftClipId: string,
    rightClipId: string,
    trackId: string,
  ) => void;
  readonly onRevealInFlow?: (clipId: string) => void;
  /**
   * Durable creative data laid against time. Absent unless the Dual Lens flag
   * is on, which is what keeps the default timeline unchanged.
   */
  readonly dataLanes?: readonly DataLane[];
  readonly artifacts?: ArtifactStore;
  readonly onDispatchArtifacts?: (transaction: ArtifactTransaction) => void;
  readonly onOpenAssetLibrary?: () => void;
  readonly onImportMedia?: (file: File) => Promise<TimelineMediaAsset>;
  readonly onBeginMediaImport?: (files: readonly File[]) => TimelinePickerBatch;
  readonly onImportFiles?: (files: readonly File[], target: DroppedFilesTarget) => void;
  readonly droppedImportProgress?: DroppedImportProgressState;
  readonly onCancelDroppedImport?: () => void;
  readonly onMediaPlaced?: (asset: TimelineMediaAsset, clipId: string) => void;
  readonly onMediaPlacement?: (
    placements: readonly TimelineMediaPlacement[],
    transaction: CommandTransaction,
  ) => void;
  /** True when the active Desktop project is bound to a native `.joyproj` folder. */
  readonly folderProjectBound?: boolean;
  readonly onReplaceAuthoredCurveSource?: (
    trackId: string,
    clip: VideoClip,
    assetId: string,
    signal: AbortSignal,
    isCurrent: () => boolean,
  ) => Promise<void>;
  /** Imports or reuses a witnessed library original inside the active `.joyproj` folder before placement. */
  readonly onResolveLibraryAssetForPlacement?: (
    source: WitnessedLibrarySource,
    surfaceGuard?: LibraryPlacementSurfaceGuard,
    commitInQueue?: (
      resolution: Extract<LibraryPlacementResolution, { kind: 'resolved' | 'passthrough' }>,
    ) => void | Promise<void>,
  ) => Promise<LibraryPlacementResolution>;
  /** Resolves an HTML5-dragged asset reference against the witnessed primary library when folder-bound. */
  readonly onResolveHtmlDraggedAssetForPlacement?: (
    assetId: string,
    surfaceGuard?: LibraryPlacementSurfaceGuard,
    commitInQueue?: (
      resolution: Extract<LibraryPlacementResolution, { kind: 'resolved' | 'passthrough' }>,
    ) => void | Promise<void>,
  ) => Promise<LibraryPlacementResolution>;
  /** Pastes the clipboard at the playhead (the App binds pasted media and copies clip state). */
  readonly onPasteClips?: () => void;
  /** The visual project, so toolbar Copy and Cut keep each clip's controller and animations. */
  readonly visualProject?: JoyProjectV1;
  /** Human labels from the creative asset catalog, keyed by opaque asset id. */
  readonly assetDisplayNames?: Readonly<Record<string, string>>;
  /** Asset ids whose file is missing from this profile; their clips are drawn as missing (T-R03). */
  readonly missingAssetIds?: ReadonlySet<string>;
  /** Opens the relink step (the Assets panel's Review dialog) from a missing clip's badge or menu. */
  readonly confirmedMissingAssetIds?: ReadonlySet<string> | undefined;
  readonly onRelinkMissing?: (assetId: string) => void;
  readonly showToast?: (message: string, kind: 'info' | 'success' | 'error') => void;
  /** The editor project revision this panel rendered; rational gestures send it as their expected revision. */
  readonly projectRevisionId?: string;
  /**
   * Dispatches a rational timeline gesture on the shared editor session (one Undo step,
   * revision checked). Without it the panel compiles the gesture and uses `onDispatch`.
   */
  readonly onEditGesture?: (
    compositionId: string,
    gesture: TimelineEditGesture,
    expectedRevisionId: string | undefined,
  ) => void;
  /** Shared with Dual Lens so lock/visibility/solo stay one source of truth. */
  readonly trackFlags?: readonly TimelineTrackView[];
  readonly onTrackFlagsChange?: (next: readonly TimelineTrackView[]) => void;
  /** Optional controlled compound-timeline view. Omit for internal drill-in state. */
  readonly activeCompositionId?: string;
  /** Called after double-clicking a merged clip or using the toolbar Back button. */
  readonly activeInstancePath?: readonly string[];
  readonly onActiveCompositionChange?: (
    compositionId: string,
    instancePath: readonly string[],
  ) => void;
  /** Selected visual object, provided by the editor when a clip/object is selected. */
  readonly selectedObject?: VisualObjectV1;
  /** Durable visual-object transaction dispatcher for property keyframes. */
  readonly onPropertyDispatch?: (transaction: VisualObjectTransaction) => void;
  /** Durable per-composition track label colors mirrored from the universal deck. */
  readonly trackLabelColors?: Readonly<Record<string, TimelineTrackLabelColor | undefined>>;
  /** Revision-bound, non-canonical timeline projection from the JOY Agent. */
  readonly agentPreview?:
    | {
        readonly runId: string;
        readonly bundleVersion: number;
        readonly canonical: AgentPreviewTimeline;
        readonly preview: AgentPreviewTimeline;
      }
    | undefined;
  /** Dockview confirms this mounted panel is actually visible to the owner. */
  readonly agentPreviewSurfaceVisible?: boolean;
  readonly surfaceAnchors?: TimelineSurfaceAnchors;
  /** Called after this mounted timeline surface has committed an immutable preview bundle. */
  readonly onAgentPreviewRendered?: (runId: string, bundleVersion: number) => void;
  readonly canUndo?: boolean;
  readonly canRedo?: boolean;
  readonly onUndo?: () => void;
  readonly onRedo?: () => void;
  readonly onOpenSubjectMasking?: () => void;
}) {
  const panelContext = useContext(EditorPanelContext);
  const monitorCropState = useSyncExternalStore(
    monitorCropBridge.subscribe,
    monitorCropBridge.getSnapshot,
    monitorCropBridge.getServerSnapshot,
  );
  // A new project must get a fresh cache scope even when this panel stays mounted.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const standaloneMediaCacheScope = useMemo(() => new TimelineMediaCacheScope(), [project.id]);
  const mediaCacheScope =
    (panelContext?.session?.timelineProject?.id === project.id
      ? panelContext.session.timelineMediaCacheScope
      : undefined) ?? standaloneMediaCacheScope;
  const liveConfirmedMissingAssetIds =
    panelContext?.confirmedMissingAssetIds ?? confirmedMissingAssetIds;
  const trimMasks = useMemo(
    () => visualProject && readVideoMaskSourceMap(visualProject),
    [visualProject],
  );
  const trimAuthority = useMemo(
    () =>
      visualProject && trimSourceAuthority(visualProject, liveConfirmedMissingAssetIds, project),
    [visualProject, liveConfirmedMissingAssetIds, project],
  );
  const [localTrackFlags, setLocalTrackFlags] = useState<readonly TimelineTrackView[]>([]);
  const [localActiveCompositionId, setLocalActiveCompositionId] = useState(
    project.rootCompositionId,
  );
  const [localInstancePath, setLocalInstancePath] = useState<readonly string[]>([]);
  const instancePath = activeInstancePathProp ?? localInstancePath;
  const trackFlags = trackFlagsProp ?? localTrackFlags;
  const setTrackFlags = onTrackFlagsChange ?? setLocalTrackFlags;
  const [selectToolRequested, setSelectToolActive] = useState(true);
  const [splitToolRequested, setSplitToolActive] = useState(false);
  const [addTrackDrawerOpen, setAddTrackDrawerOpen] = useState(false);
  const [cursorDrawerOpen, setCursorDrawerOpen] = useState(false);
  const [trackDensityDrawerOpen, setTrackDensityDrawerOpen] = useState(false);
  const [timelineTrackDensity, setTimelineTrackDensity] = useState<'large' | 'small'>('large');
  const addTrackDrawerRef = useRef<HTMLDivElement | null>(null);
  const cursorDrawerRef = useRef<HTMLDivElement | null>(null);
  const trackDensityDrawerRef = useRef<HTMLDivElement | null>(null);
  const handleToggleAddTrackDrawer = useCallback(() => {
    setCursorDrawerOpen(false);
    setTrackDensityDrawerOpen(false);
    setAddTrackDrawerOpen((open) => !open);
  }, []);
  const handleToggleCursorDrawer = useCallback(() => {
    setAddTrackDrawerOpen(false);
    setTrackDensityDrawerOpen(false);
    setCursorDrawerOpen((open) => !open);
  }, []);
  const handleToggleTrackDensityDrawer = useCallback(() => {
    setAddTrackDrawerOpen(false);
    setCursorDrawerOpen(false);
    setTrackDensityDrawerOpen((open) => !open);
  }, []);
  useEffect(() => {
    if (!addTrackDrawerOpen && !cursorDrawerOpen && !trackDensityDrawerOpen) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node | null;
      if (
        addTrackDrawerOpen &&
        addTrackDrawerRef.current !== null &&
        target !== null &&
        !addTrackDrawerRef.current.contains(target)
      ) {
        setAddTrackDrawerOpen(false);
      }
      if (
        cursorDrawerOpen &&
        cursorDrawerRef.current !== null &&
        target !== null &&
        !cursorDrawerRef.current.contains(target)
      ) {
        setCursorDrawerOpen(false);
      }
      if (
        trackDensityDrawerOpen &&
        trackDensityDrawerRef.current !== null &&
        target !== null &&
        !trackDensityDrawerRef.current.contains(target)
      ) {
        setTrackDensityDrawerOpen(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAddTrackDrawerOpen(false);
        setCursorDrawerOpen(false);
        setTrackDensityDrawerOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [addTrackDrawerOpen, cursorDrawerOpen, trackDensityDrawerOpen]);
  const [curvesDrawerOpen, setCurvesDrawerOpen] = useState(false);
  const [curvesDrawerMode, setCurvesDrawerMode] = useState<TimelineCurvesDrawerMode>('dopesheet');
  const [curvesChannel, setCurvesChannel] = useState<TimelineCurvesChannel>('x');
  const [ccDrawerOpen, setCcDrawerOpen] = useState(false);
  const [ccLanguage, setCcLanguage] = useState('en');
  const [ccModel, setCcModel] = useState('whisper-small');
  const [mixerOpen, setMixerOpen] = useState(false);
  const mixerAnchorRef = useRef<HTMLButtonElement | null>(null);
  const meterHandleRef = useRef<TimelineMasterMeterHandle | null>(null);
  const [localEditTool, setLocalEditTool] = useState<TimelineEditTool | undefined>(undefined);
  const editTool = onEditToolChange ? editToolProp : localEditTool;
  const setEditTool = onEditToolChange ?? setLocalEditTool;
  const selectToolActive = editTool === undefined && selectToolRequested;
  const splitToolActive = editTool === undefined && splitToolRequested;
  const toggleEditTool = (tool: TimelineEditTool) => {
    const next = editTool === tool ? undefined : tool;
    setEditTool(next);
    setSplitToolActive(false);
    setSelectToolActive(next === undefined);
  };
  const [internalSnapping, setInternalSnapping] = useState(true);
  const snapping = snappingProp ?? internalSnapping;
  const handleToggleSnapping = () => {
    if (onSnappingChange) {
      onSnappingChange(!snapping);
    } else {
      setInternalSnapping(!snapping);
    }
  };
  const [splitGuideUs, setSplitGuideUs] = useState<number | undefined>(undefined);
  const [movePreview, setMovePreview] = useState<MovePreview | undefined>(undefined);
  const [tracksViewportWidthPx, setTracksViewportWidthPx] = useState(0);
  const [tracksScrollLeft, setTracksScrollLeft] = useState(0);
  const tracksScrollLeftRef = useRef(0);
  const lastCommittedBucketRef = useRef(0);
  const scrollSettleTimerRef = useRef<number | undefined>(undefined);
  const playheadElRef = useRef<HTMLSpanElement | null>(null);
  const playheadScrubElRef = useRef<HTMLSpanElement | null>(null);
  const gridElRef = useRef<HTMLDivElement | null>(null);
  const playheadLanePxRef = useRef(0);
  const syncScrollImperativeDom = useCallback((scrollLeft: number) => {
    if (gridElRef.current !== null) {
      gridElRef.current.style.clipPath = scrollLeft > 0 ? `inset(0px 0px 0px ${scrollLeft}px)` : '';
    }
    const hidden = playheadLanePxRef.current < scrollLeft;
    if (playheadElRef.current !== null) {
      playheadElRef.current.style.visibility = hidden ? 'hidden' : '';
    }
    if (playheadScrubElRef.current !== null) {
      playheadScrubElRef.current.style.visibility = hidden ? 'hidden' : '';
    }
  }, []);
  const zoomSliderRafRef = useRef<number | undefined>(undefined);
  const zoomSliderActiveFrameRef = useRef(false);
  const pendingZoomSliderPpsRef = useRef<number | undefined>(undefined);
  const lastZoomSliderSentPpsRef = useRef<number | undefined>(undefined);
  // Static track header gutter width (not draggable/expandable).
  const [, setPanelWidthPx] = useState(0);
  const trackGutterWidthPx = TIMELINE_TRACK_GUTTER_WIDTH_PX;
  const [showAnimatedProperties, setShowAnimatedProperties] = useState(true);
  /** Clip being dragged over by an effect or transition — shows amber highlight. */
  const [dragEffectOverClipId, setDragEffectOverClipId] = useState<string | null>(null);
  const [fileDropIndicator, setFileDropIndicator] = useState<TimelineFileDropIndicator | undefined>(
    undefined,
  );
  // Dockview can remount a clip after its first selection click. Keep the
  // double-click window at the panel level so a composition still opens when
  // the browser reports two independent detail=1 events.
  const compoundClickRef = useRef<{ readonly clipId: string; readonly at: number } | undefined>(
    undefined,
  );
  // §6.2: collapsed by default, so standard editing is visually unchanged.
  const [dataLanesOpen, setDataLanesOpen] = useState(false);
  const { selectedMarkerId, selectMarker, removeMarker } = useTimelineMarkerSelection(markers, {
    clipSelected: selectedIds.length > 0,
    ...(onRemoveMarker === undefined ? {} : { onRemoveMarker }),
  });
  const [selectedGapKey, setSelectedGapKey] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (selectedIds.length > 0) setSelectedGapKey(undefined);
  }, [selectedIds.length]);
  const [menu, setMenu] = useState<
    | { x: number; y: number; items: readonly ContextMenuItem[]; trackId?: string; clipId?: string }
    | undefined
  >(undefined);
  const [colorMenuTrackId, setColorMenuTrackId] = useState<string | undefined>();
  const colorMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const handleTrackColorClick = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const trigger = event.currentTarget;
    const trackId = trigger.closest<HTMLElement>('.timeline-track-header')?.dataset.trackId;
    if (trackId === undefined) return;
    colorMenuTriggerRef.current = trigger;
    setColorMenuTrackId((current) => (current === trackId ? undefined : trackId));
  }, []);
  const [marqueeRect, setMarqueeRect] = useState<TimelineRect | undefined>(undefined);
  const marqueeRef = useRef<{
    origin: TimelinePoint;
    baselineIds: readonly string[];
    additive: boolean;
    pointerId: number;
    capture: HTMLElement;
  } | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pointerDndRootRef = useRef<HTMLElement | null>(null);
  const laneMeasureRef = useRef<HTMLDivElement | null>(null);
  const activeTrackDragRef = useRef<
    { readonly trackId: string; readonly family: ProfessionalTrackFamily } | undefined
  >(undefined);

  const requestedCompositionId = activeCompositionIdProp ?? localActiveCompositionId;
  const activeCompositionId =
    project.compositions[requestedCompositionId] === undefined
      ? project.rootCompositionId
      : requestedCompositionId;
  const composition = project.compositions[activeCompositionId];
  useLayoutEffect(() => {
    const panel = pointerDndRootRef.current;
    if (!panel || !agentPreviewSurfaceVisible) return;
    return surfaceAnchors?.register(panel, {
      compositionId: activeCompositionId,
      occurrencePath: instancePath,
    });
  }, [surfaceAnchors, agentPreviewSurfaceVisible, activeCompositionId, instancePath]);
  if (composition === undefined) throw new Error('timeline root composition is unavailable');
  const isCompoundView = activeCompositionId !== project.rootCompositionId;
  // Keep the moved Monitor field on its shared root-composition transport,
  // including when the Timeline is showing a nested composition.
  const rootComposition = project.compositions[project.rootCompositionId] ?? composition;
  const timecodeControls = panelContext?.monitorTransport ?? {
    playheadUs,
    frameRate: monitorFrameRate(rootComposition.frameRate),
    seekTo: (timeUs: number) =>
      onSeek(Math.min(Math.max(0, rootComposition.durationUs), Math.max(0, timeUs))),
  };

  useEffect(() => {
    if (activeCompositionIdProp !== undefined) return;
    if (project.compositions[localActiveCompositionId] !== undefined) return;
    setLocalActiveCompositionId(project.rootCompositionId);
    setLocalInstancePath([]);
  }, [activeCompositionIdProp, localActiveCompositionId, project]);

  const setActiveComposition = useCallback(
    (compositionId: string, nextPath: readonly string[]) => {
      if (project.compositions[compositionId] === undefined) return;
      if (activeCompositionIdProp === undefined) {
        setLocalActiveCompositionId(compositionId);
        setLocalInstancePath(nextPath);
      }
      onActiveCompositionChange?.(compositionId, nextPath);
    },
    [activeCompositionIdProp, onActiveCompositionChange, project.compositions],
  );

  useEffect(() => {
    if (agentPreview === undefined || activeCompositionId === project.rootCompositionId) return;
    // Timeline preview data is root-composition scoped. Bring its concrete
    // overlay into the user's current view instead of claiming readiness from
    // a nested composition that cannot draw the staged geometry.
    setLocalInstancePath([]);
    onClearSelection();
    setActiveComposition(project.rootCompositionId, []);
  }, [
    activeCompositionId,
    agentPreview,
    onClearSelection,
    project.rootCompositionId,
    setActiveComposition,
  ]);

  useEffect(() => {
    if (!import.meta.env.DEV || typeof window === 'undefined') return;
    const bridge = {
      runFullMatrix: async () => {
        const mod = await import('./timeline/c127-monitor-inspector-timeline-qualification.js');
        return mod.runC127MonitorInspectorTimelineMatrix();
      },
    };
    (
      window as Window & { __joyTimelineInspectorQualification?: typeof bridge }
    ).__joyTimelineInspectorQualification = bridge;
    return () => {
      const host = window as Window & { __joyTimelineInspectorQualification?: typeof bridge };
      if (host.__joyTimelineInspectorQualification === bridge) {
        delete host.__joyTimelineInspectorQualification;
      }
    };
  }, []);

  const openCompoundComposition = useCallback(
    (compositionId: string, clipId: string) => {
      if (project.compositions[compositionId] === undefined) return;
      // Verify the exact occurrence in this parent; a duplicate child ID is not a path.
      if (
        !composition.tracks.some((track) =>
          track.clips.some(
            (clip) =>
              clip.id === clipId &&
              clip.kind === 'composition' &&
              clip.compositionId === compositionId,
          ),
        )
      )
        return;
      compoundClickRef.current = undefined;
      onClearSelection();
      setActiveComposition(compositionId, [...instancePath, clipId]);
    },
    [composition, instancePath, onClearSelection, project.compositions, setActiveComposition],
  );

  const closeCompoundComposition = useCallback(() => {
    if (!isCompoundView) return;
    const parentPath = instancePath.slice(0, -1);
    // Walk the exact prefix from root rather than searching for any parent of a reused child.
    let parent = project.rootCompositionId;
    for (const clipId of parentPath) {
      const clip = project.compositions[parent]?.tracks
        .flatMap((track) => track.clips)
        .find((entry) => entry.id === clipId);
      if (clip?.kind !== 'composition') {
        parent = project.rootCompositionId;
        break;
      }
      parent = clip.compositionId;
    }
    onClearSelection();
    setActiveComposition(parent, parent === project.rootCompositionId ? [] : parentPath);
  }, [instancePath, isCompoundView, onClearSelection, project, setActiveComposition]);
  const timelineDurationUs = timelineEffectiveDurationUs(
    composition,
    markers.map((marker) => marker.timeUs),
  );
  const fitContentDurationUs = useMemo(() => {
    let maxClipEndUs = 0;
    for (const track of composition.tracks) {
      for (const clip of track.clips) {
        const endUs = clip.startUs + clip.durationUs;
        if (endUs > maxClipEndUs) maxClipEndUs = endUs;
      }
    }
    return maxClipEndUs > 0
      ? Math.min(timelineDurationUs, Math.max(1_000_000, Math.round(maxClipEndUs * 1.04)))
      : timelineDurationUs;
  }, [composition.tracks, timelineDurationUs]);

  const linkedAudioInputs = useMemo(
    () => collectLinkedAudioInputs(composition.tracks, elementKinds),
    [composition.tracks, elementKinds],
  );
  const presentationBindings = useMemo(
    () => (visualProject === undefined ? undefined : readClipObjectMap(visualProject)),
    [visualProject],
  );
  // The span on screen, so only the clips in or near it are probed for audio (nothing is known before the first measure).
  const linkedAudioVisibleRange = useMemo(
    () =>
      tracksViewportWidthPx > 0 && viewport.pixelsPerSecond > 0
        ? {
            startUs: Math.floor((tracksScrollLeft / viewport.pixelsPerSecond) * 1_000_000),
            endUs: Math.ceil(
              ((tracksScrollLeft + tracksViewportWidthPx) / viewport.pixelsPerSecond) * 1_000_000,
            ),
          }
        : undefined,
    [tracksScrollLeft, tracksViewportWidthPx, viewport.pixelsPerSecond],
  );
  const tracks = useMemo(() => {
    const familyIndexes: Record<'visual' | 'audio', number> = { visual: 0, audio: 0 };
    return sortTracksForTimelineDisplay(composition.tracks, elementKinds).map((track, index) => {
      const saved = trackFlags.find((item) => item.id === track.id);
      const family = timelineTrackFamily(track, elementKinds);
      const deckTrack = visualProject?.timelineTrackDeck?.rows.find(
        (row) => row.compositionId === composition.id && row.trackId === track.id,
      );
      const creativeTrack = visualProject?.compositions?.[composition.id]?.tracks.find(
        (row) => row.id === track.id,
      );
      familyIndexes[family] += 1;
      return {
        ...(saved ?? {
          id: track.id,
          heightPx: 44,
          locked: false,
          muted: false,
          solo: false,
          order: index,
        }),
        locked: track.locked ?? saved?.locked ?? false,
        muted: track.muted ?? saved?.muted ?? false,
        solo: effectiveTrackSolo({ deck: deckTrack, creative: creativeTrack, classic: track }),
        // The schema command is the output source of truth; visibility in this
        // presentation model must follow it after undo/redo or another surface.
        visible: effectiveTrackEnabled({
          classic: track,
          creative: creativeTrack,
          deck: deckTrack,
        }),
        family,
        familyIndex: familyIndexes[family],
      };
    });
  }, [composition.id, composition.tracks, elementKinds, trackFlags, visualProject]);
  // 5C-02: Compute stable bottom-up visual (Vn..V1) and top-down audio (A1..An) codes
  // across the full displayed stack BEFORE virtualization without altering track IDs or order.
  const stableTrackDisplayById = useMemo(
    () =>
      new Map<string, TimelineTrackDisplayEntry>(
        buildStableTimelineTrackDisplay(
          tracks.map((track) => {
            const source = composition.tracks.find((item) => item.id === track.id);
            const kind: TimelineTrackKind = track.family === 'audio' ? 'audio' : 'video';
            const dspEffects =
              source !== undefined &&
              'effects' in source &&
              Array.isArray((source as { readonly effects?: readonly unknown[] }).effects)
                ? (
                    source as {
                      readonly effects: readonly {
                        readonly enabled?: boolean;
                        readonly bypassed?: boolean;
                        readonly active?: boolean;
                      }[];
                    }
                  ).effects
                : undefined;
            return {
              id: track.id,
              kind,
              ...(source?.name === undefined ? {} : { name: source.name }),
              visible: track.visible,
              locked: track.locked,
              muted: track.muted,
              solo: track.solo,
              ...(dspEffects === undefined ? {} : { dspEffects }),
            };
          }),
        ).map((entry) => [entry.id, entry] as const),
      ),
    [composition.tracks, tracks],
  );
  /**
   * Selection must be committed in one render.  The fallback keeps standalone
   * TimelinePanel consumers compatible while the controlled App path uses its
   * real replace-selection callback.
   */
  const replaceSelection = useCallback(
    (ids: readonly string[]) => {
      const uniqueIds = [...new Set(ids)];
      if (onSelectClips !== undefined) {
        onSelectClips(uniqueIds);
        return;
      }
      onClearSelection();
      uniqueIds.forEach((id) => onToggleSelection(id));
    },
    [onClearSelection, onSelectClips, onToggleSelection],
  );
  const selectClip = useCallback(
    (clipId: string, additive: boolean) => {
      const clickedClip = composition.tracks
        .flatMap((track) => track.clips)
        .find((clip) => clip.id === clipId);
      if (!additive && clickedClip?.kind === 'composition') {
        const now = Date.now();
        const previous = compoundClickRef.current;
        if (previous?.clipId === clipId && now - previous.at < 650) {
          openCompoundComposition(clickedClip.compositionId, clickedClip.id);
          return;
        }
        compoundClickRef.current = { clipId, at: now };
      } else {
        compoundClickRef.current = undefined;
      }
      if (additive) onToggleSelection(clipId);
      else replaceSelection([clipId]);
    },
    [composition.tracks, onToggleSelection, openCompoundComposition, replaceSelection],
  );
  const compositionRef = useRef(composition);
  const selectionKey = JSON.stringify(selectedIds);
  const replacementOwner = useRef({
    mediaCacheScope,
    selectionKey,
    selectionRevision: 0,
  });
  useLayoutEffect(() => {
    const previous = replacementOwner.current;
    replacementOwner.current = {
      mediaCacheScope,
      selectionKey,
      selectionRevision:
        previous.selectionRevision + Number(previous.selectionKey !== selectionKey),
    };
  }, [mediaCacheScope, selectionKey]);
  const visualProjectRef = useRef(visualProject);
  const instancePathRef = useRef(instancePath);
  const tracksRef = useRef(tracks);
  const playheadUsRef = useRef(playheadUs);
  const elementKindsRef = useRef(elementKinds);
  const showToastRef = useRef(showToast);
  const importingRef = useRef(false);
  const activePickerBatch = useRef<TimelinePickerBatch | null>(null);
  const mountedRef = useRef(true);
  const surfaceAbortRef = useRef<AbortController>(new AbortController());
  compositionRef.current = composition;
  visualProjectRef.current = visualProject;
  instancePathRef.current = instancePath;
  tracksRef.current = tracks;
  playheadUsRef.current = playheadUs;
  elementKindsRef.current = elementKinds;
  showToastRef.current = showToast;
  useEffect(() => {
    mountedRef.current = true;
    const abortController = new AbortController();
    surfaceAbortRef.current = abortController;
    return () => {
      mountedRef.current = false;
      if (scrollSettleTimerRef.current !== undefined) {
        window.clearTimeout(scrollSettleTimerRef.current);
        scrollSettleTimerRef.current = undefined;
      }
      if (zoomSliderRafRef.current !== undefined) {
        cancelAnimationFrame(zoomSliderRafRef.current);
        zoomSliderRafRef.current = undefined;
      }
      abortController.abort();
      const batch = activePickerBatch.current;
      activePickerBatch.current = null;
      batch?.cancel();
      batch?.finish();
    };
  }, []);

  // Keep every real track mounted. The previous viewport filter always used a
  // zero scroll offset and supplied no spacer rows, so tracks below the first
  // viewport (notably Audio in the showcase) could never render or be reached.
  // The scroll container already bounds paint work and this guarantees that
  // authored layers remain discoverable, selectable, and keyboard accessible.
  const visible = tracks;

  // Measure after browser layout, including the first size. Reading during the
  // dock's commit synchronously lays out the whole workspace.
  useEffect(() => {
    const root = scrollRef.current;
    if (root === null) return;
    const measure = () => setTracksViewportWidthPx(root.clientWidth);
    if (typeof ResizeObserver === 'undefined') {
      measure();
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!autoFit) return;
    const width = timelineContentWidthPx(tracksViewportWidthPx, trackGutterWidthPx);
    if (width <= 0) return;
    onViewportChange({
      ...viewport,
      pixelsPerSecond: fitPixelsPerSecond(fitContentDurationUs, width),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fit writer
  }, [autoFit, fitContentDurationUs, onViewportChange, tracksViewportWidthPx, trackGutterWidthPx]);

  // The 40 % ceiling of the track titles follows the panel width.
  useEffect(() => {
    const panel = pointerDndRootRef.current;
    if (panel === null) return;
    const measure = () => {
      const width = panel.clientWidth;
      if (width > 0) setPanelWidthPx(width);
      surfaceAnchors?.invalidate();
    };
    if (typeof ResizeObserver === 'undefined') {
      measure();
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [surfaceAnchors]);

  useLayoutEffect(() => {
    surfaceAnchors?.invalidate();
  }, [surfaceAnchors, composition, viewport.pixelsPerSecond, trackGutterWidthPx]);

  useEffect(() => {
    if (!playing || autoFit) return;
    const root = scrollRef.current;
    if (root === null) return;
    const next = timelineFollowScrollLeft({
      scrollLeft: root.scrollLeft,
      clientWidth: root.clientWidth,
      scrollWidth: root.scrollWidth,
      gutterWidthPx: trackGutterWidthPx,
      playheadContentX:
        trackGutterWidthPx +
        timeToPixel(Math.min(playheadUs, timelineDurationUs), {
          originUs: 0,
          pixelsPerSecond: viewport.pixelsPerSecond,
        }),
    });
    if (Math.abs(next - root.scrollLeft) >= 1) {
      root.scrollLeft = next;
      tracksScrollLeftRef.current = root.scrollLeft;
      lastCommittedBucketRef.current = root.scrollLeft;
      root.style.setProperty('--timeline-scroll-left', `${root.scrollLeft}px`);
      syncScrollImperativeDom(root.scrollLeft);
      setTracksScrollLeft(root.scrollLeft);
    }
  }, [
    autoFit,
    playing,
    playheadUs,
    syncScrollImperativeDom,
    timelineDurationUs,
    trackGutterWidthPx,
    viewport.pixelsPerSecond,
  ]);

  // Undo labels and menus name a track by its code (V1, A1), never by its id.
  const trackCodeFor = (id: string): string => {
    const stable = stableTrackDisplayById.get(id);
    if (stable !== undefined) return stable.code;
    const shown = tracks.find((track) => track.id === id);
    return shown === undefined ? 'track' : professionalTrackCode(shown.family, shown.familyIndex);
  };

  const toggle = (id: string, flag: 'locked' | 'muted' | 'solo') => {
    const toggledTrack = composition.tracks.find((track) => track.id === id);
    const shownTrack = trackCodeFor(id);
    if (flag === 'locked') {
      const current = toggledTrack?.locked === true;
      onDispatch({
        label: current ? `Unlock ${shownTrack}` : `Lock ${shownTrack}`,
        commands: [
          {
            type: 'timeline.setTrackLocked',
            payload: { compositionId: composition.id, trackId: id, locked: !current },
          },
        ],
      });
      return;
    }
    if (flag === 'muted') {
      const current = toggledTrack?.muted === true;
      onDispatch({
        label: current ? `Unmute ${shownTrack}` : `Mute ${shownTrack}`,
        commands: [
          {
            type: 'timeline.setTrackMuted',
            payload: { compositionId: composition.id, trackId: id, muted: !current },
          },
        ],
      });
      return;
    }
    if (flag === 'solo') {
      const current = tracks.find((track) => track.id === id)?.solo === true;
      onDispatch({
        label: current ? `Unsolo ${shownTrack}` : `Solo ${shownTrack}`,
        commands: [
          {
            type: 'timeline.setTrackSolo',
            payload: { compositionId: composition.id, trackId: id, solo: !current },
          },
        ],
      });
      return;
    }
    const next = tracks
      .map((track) => (track.id === id ? toggleTrackFlag(track, flag) : track))
      .map(({ id: trackId, heightPx, locked, visible, solo }) => ({
        id: trackId,
        heightPx,
        locked,
        visible,
        solo,
      }));
    setTrackFlags(next);
  };

  const setVisibility = (id: string, visible: boolean) => {
    if (composition.tracks.find((track) => track.id === id) === undefined) return;
    const shownCode = trackCodeFor(id);
    onDispatch({
      label: visible ? `Show ${shownCode}` : `Hide ${shownCode}`,
      commands: [
        {
          type: 'property.setTrackEnabled',
          payload: { compositionId: composition.id, trackId: id, enabled: visible },
        },
      ],
    });
    const next = tracks
      .map((track) => (track.id === id ? { ...track, visible } : track))
      .map(({ id: trackId, heightPx, locked, visible: trackVisible, solo }) => ({
        id: trackId,
        heightPx,
        locked,
        visible: trackVisible,
        solo,
      }));
    setTrackFlags(next);
  };

  const collectMarqueeIds = useCallback((rect: TimelineRect): readonly string[] => {
    const root = scrollRef.current;
    if (root === null) return [];
    return Array.from(root.querySelectorAll<HTMLElement>('.timeline-clip[data-clip-id]'))
      .filter((element) => {
        const bounds = element.getBoundingClientRect();
        return timelineRectsIntersect(rect, {
          left: bounds.left,
          top: bounds.top,
          right: bounds.right,
          bottom: bounds.bottom,
        });
      })
      .map((element) => element.dataset.clipId)
      .filter((id): id is string => id !== undefined);
  }, []);

  const endMarquee = useCallback(
    (event: PointerEvent<HTMLElement>, canceled = false) => {
      const gesture = marqueeRef.current;
      if (gesture === null) return;
      if (gesture.capture.hasPointerCapture(gesture.pointerId)) {
        gesture.capture.releasePointerCapture(gesture.pointerId);
      }
      marqueeRef.current = null;
      const rect = marqueeRect;
      setMarqueeRect(undefined);
      if (canceled || rect === undefined) {
        if (
          !canceled &&
          !hasExceededMarqueeThreshold(gesture.origin, { x: event.clientX, y: event.clientY })
        ) {
          onClearSelection();
          const bounds = event.currentTarget.getBoundingClientRect();
          onSeek(
            pixelToTime(event.clientX - bounds.left, {
              originUs: 0,
              pixelsPerSecond: viewport.pixelsPerSecond,
            }),
          );
        }
        return;
      }
      const nextIds = unionTimelineSelection(
        gesture.baselineIds,
        collectMarqueeIds(rect),
        gesture.additive,
      );
      replaceSelection(nextIds);
    },
    [
      collectMarqueeIds,
      marqueeRect,
      onClearSelection,
      onSeek,
      replaceSelection,
      viewport.pixelsPerSecond,
    ],
  );

  const beginMarquee = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (!selectToolActive || splitToolActive || event.target !== event.currentTarget) return;
      event.preventDefault();
      const capture = event.currentTarget;
      capture.setPointerCapture(event.pointerId);
      marqueeRef.current = {
        origin: { x: event.clientX, y: event.clientY },
        baselineIds: [...selectedIds],
        additive: event.metaKey || event.ctrlKey || event.shiftKey,
        pointerId: event.pointerId,
        capture,
      };
      setMarqueeRect(undefined);
    },
    [selectToolActive, selectedIds, splitToolActive],
  );

  const updateMarquee = useCallback((event: PointerEvent<HTMLElement>) => {
    const gesture = marqueeRef.current;
    if (gesture === null) return;
    const point = { x: event.clientX, y: event.clientY };
    if (!hasExceededMarqueeThreshold(gesture.origin, point)) return;
    setMarqueeRect(normalizeTimelineRect(gesture.origin, point));
  }, []);

  const selected = selectedIds
    .map((id) =>
      composition.tracks
        .flatMap((track) => track.clips.map((clip) => ({ clip, track })))
        .find((item) => item.clip.id === id),
    )
    .find((item) => item !== undefined);

  const mergeSelection = useMemo(() => {
    const selectedIdSet = new Set(selectedIds);
    const entries = composition.tracks.flatMap((track) =>
      track.clips.filter((clip) => selectedIdSet.has(clip.id)).map((clip) => ({ track, clip })),
    );
    if (entries.length < 2) {
      return { eligible: false as const, reason: 'Select two or more clips to merge.' };
    }
    const trackId = entries[0]?.track.id;
    if (trackId === undefined || entries.some((entry) => entry.track.id !== trackId)) {
      return {
        eligible: false as const,
        reason: 'Merge clips must be selected on one track.',
      };
    }
    if (tracks.find((track) => track.id === trackId)?.locked === true) {
      return { eligible: false as const, reason: 'Unlock the track before merging clips.' };
    }
    const sourceTrack = composition.tracks.find((track) => track.id === trackId);
    if (sourceTrack === undefined) {
      return { eligible: false as const, reason: 'The selected track is unavailable.' };
    }
    const ordered = [...sourceTrack.clips].sort((a, b) => a.startUs - b.startUs);
    const selectedIndexes = ordered
      .map((clip, index) => (selectedIdSet.has(clip.id) ? index : -1))
      .filter((index) => index >= 0);
    const firstIndex = selectedIndexes[0];
    if (
      firstIndex === undefined ||
      selectedIndexes.some((index, offset) => index !== firstIndex + offset)
    ) {
      return {
        eligible: false as const,
        reason: 'Merge requires a contiguous run without unselected clips between it.',
      };
    }
    return {
      eligible: true as const,
      trackId,
      clipIds: selectedIndexes.map((index) => ordered[index]!.id),
    };
  }, [composition.tracks, selectedIds, tracks]);

  const selectedTrackView =
    selected === undefined ? undefined : tracks.find((t) => t.id === selected.track.id);
  const selectedLocked = selectedTrackView?.locked === true;
  const canSplitAtPlayhead =
    selected !== undefined &&
    selectedTrackView !== undefined &&
    !selectedLocked &&
    playheadUs > selected.clip.startUs &&
    playheadUs < selected.clip.startUs + selected.clip.durationUs;
  const canDuplicate = selected !== undefined && !selectedLocked;
  const canDelete = selected !== undefined && !selectedLocked;

  const clipboardData = getTimelineClipClipboard();
  const canPaste = clipboardData !== undefined && clipboardData.items.length > 0;

  // Copy and cut act on the whole selection; a clip outside the selection acts alone.
  const clipIdsFor = (clipId: string): readonly string[] =>
    selectedIds.includes(clipId) ? selectedIds : [clipId];
  const copyClipIds = (ids: readonly string[]) => {
    if (ids.length === 0) return;
    const copied = copyTimelineClips(composition, ids, visualProject);
    if (copied) {
      showToast?.(
        `Copied ${copied.items.length} clip${copied.items.length === 1 ? '' : 's'}.`,
        'info',
      );
    }
  };
  const cutClipIds = (ids: readonly string[]) => {
    if (ids.length === 0) return;
    const plan = buildTimelineCutPlan({
      composition,
      selectedClipIds: ids,
      tracks,
      ...(visualProject === undefined ? {} : { visualProject }),
    });
    if (plan.ok) {
      onDispatch(plan.transaction);
      onClearSelection();
      showToast?.(
        `Cut ${plan.removedClipIds.length} clip${plan.removedClipIds.length === 1 ? '' : 's'}.`,
        'info',
      );
    } else {
      showToast?.(plan.reason, 'info');
    }
  };
  // Paste is owned by the App: it binds pasted media and copies clip state in one undo step.
  const handlePaste = () => {
    if (onPasteClips === undefined) {
      showToast?.('Paste is not available in this view.', 'info');
      return;
    }
    onPasteClips();
  };

  const frameUs = useMemo(() => frameDurationUs(composition.frameRate), [composition.frameRate]);
  // Which clips carry an effect, a filter or a transition (their small icons).
  const clipEffectFlags = useMemo(
    () => (visualProject === undefined ? {} : computeClipEffectFlags(visualProject)),
    [visualProject],
  );
  const staticSnapAnchors = useMemo(
    () =>
      collectTimelineSnapAnchors({
        composition,
        markers,
      }),
    [composition, markers],
  );
  const getLiveSnapAnchors = useCallback((): readonly number[] => {
    const livePlayhead = playheadUsRef.current;
    return staticSnapAnchors.includes(livePlayhead)
      ? staticSnapAnchors
      : [...staticSnapAnchors, livePlayhead];
  }, [staticSnapAnchors]);
  const timelineDropTimeAt = useCallback(
    (clientX: number, rect: DOMRect) => {
      const pixelsPerSecond = Math.max(1, viewport.pixelsPerSecond);
      const pxPerUs = pixelsPerSecond / 1_000_000;
      return snapTimelineTimeUs({
        rawTimeUs: pixelToTime(clientX - rect.left, {
          originUs: 0,
          pixelsPerSecond,
        }),
        snapping,
        anchorsUs: getLiveSnapAnchors(),
        frameUs,
        frameRate: composition.frameRate,
        toleranceUs: DEFAULT_SNAP_THRESHOLD_PX / pxPerUs,
      });
    },
    [composition.frameRate, frameUs, getLiveSnapAnchors, snapping, viewport.pixelsPerSecond],
  );

  const snapClipStartUs = useCallback(
    (clipId: string, rawStartUs: number) => {
      if (!snapping) return Math.max(0, Math.round(rawStartUs));
      const movingIds = new Set(selectedIds.includes(clipId) ? selectedIds : [clipId]);
      const anchorsUs = [
        playheadUsRef.current,
        ...markers.map((marker) => marker.timeUs),
        ...composition.tracks.flatMap((track) =>
          track.clips
            .filter((clip) => !movingIds.has(clip.id))
            .flatMap((clip) => [clip.startUs, clip.startUs + clip.durationUs]),
        ),
      ];
      const dropUs = snapTimelineDropTimeUs({
        rawTimeUs: rawStartUs,
        anchorsUs,
        frameUs,
        toleranceUs: (8 * 1_000_000) / Math.max(1, viewport.pixelsPerSecond),
      });
      // Land on an exact rational frame start (24000/1001, 30000/1001 and integer rates).
      return frameStartUs(nearestFrameIndex(dropUs, composition.frameRate), composition.frameRate);
    },
    [
      composition.frameRate,
      composition.tracks,
      frameUs,
      markers,
      selectedIds,
      snapping,
      viewport.pixelsPerSecond,
    ],
  );

  const scrollTimelineNearPointer = useCallback((clientX: number, clientY: number) => {
    const root = scrollRef.current;
    if (root === null) return undefined;
    const rect = root.getBoundingClientRect();
    const edgePx = 40;
    let nearEdge = false;
    const previousScrollLeft = root.scrollLeft;
    if (clientX < rect.left + edgePx) {
      nearEdge = true;
      root.scrollLeft = Math.max(0, root.scrollLeft - Math.max(8, rect.left + edgePx - clientX));
    } else if (clientX > rect.right - edgePx) {
      nearEdge = true;
      root.scrollLeft += Math.max(8, clientX - (rect.right - edgePx));
    }
    if (clientY < rect.top + edgePx) {
      nearEdge = true;
      root.scrollTop = Math.max(0, root.scrollTop - Math.max(8, rect.top + edgePx - clientY));
    } else if (clientY > rect.bottom - edgePx) {
      nearEdge = true;
      root.scrollTop += Math.max(8, clientY - (rect.bottom - edgePx));
    }
    return nearEdge ? root.scrollLeft - previousScrollLeft : undefined;
  }, []);

  const scrollLibraryPointerNearEdge = useCallback(
    (clientX: number, clientY: number) => {
      const root = scrollRef.current;
      if (root === null) return undefined;
      const rect = root.getBoundingClientRect();
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        return undefined;
      }
      return scrollTimelineNearPointer(clientX, clientY);
    },
    [scrollTimelineNearPointer],
  );
  const libraryDragAutoScroll = useMemo(
    () => createTimelineEdgeAutoScrollLoop(scrollLibraryPointerNearEdge),
    [scrollLibraryPointerNearEdge],
  );
  useEffect(() => () => libraryDragAutoScroll.stop(), [libraryDragAutoScroll]);

  const dispatchSplitAt = useCallback(
    (trackId: string, clipId: string, atUs: number) => {
      if (composition.tracks.find((track) => track.id === trackId)?.locked === true) return;
      onDispatch({
        label: `Split ${clipHistoryName(composition.tracks, clipId, assetDisplayNames)}`,
        commands: [
          {
            type: 'timeline.splitClip',
            payload: {
              compositionId: composition.id,
              trackId,
              clipId,
              atUs,
              newClipId: `${clipId}-split-${atUs}`,
            },
          },
        ],
      });
    },
    [assetDisplayNames, composition.id, composition.tracks, onDispatch],
  );

  const dispatchRippleDeleteGap = useCallback(
    (trackId: string, gap: TimelineGap) => {
      const track = composition.tracks.find((item) => item.id === trackId);
      if (track === undefined) return;
      const plan = buildRippleDeleteGapPlan(trackId, track.clips, gap, {
        locked: track.locked === true,
      });
      if (plan === undefined) return;
      onDispatch({
        label: 'Ripple Delete Gap',
        commands: plan.moves.map((move) => ({
          type: 'timeline.moveClip' as const,
          payload: {
            compositionId: composition.id,
            trackId,
            clipId: move.clipId,
            newStartUs: move.toStartUs,
          },
        })),
      });
    },
    [composition.id, composition.tracks, onDispatch],
  );

  /**
   * One rule for a clip or group move, shared by the drop and by the ghost shown while dragging: the clips land
   * together at the nearest free spot. Only a locked track or the wrong track family refuses, and says why.
   */
  const planMove = (
    trackId: string,
    clipId: string,
    newStartUs: number,
    targetTrackId = trackId,
  ): MovePlan | undefined => {
    const source = composition.tracks.find((candidate) => candidate.id === trackId);
    const clip = source?.clips.find((candidate) => candidate.id === clipId);
    const target = composition.tracks.find((candidate) => candidate.id === targetTrackId);
    const targetView = tracks.find((candidate) => candidate.id === targetTrackId);
    if (source === undefined || clip === undefined || target === undefined) return undefined;
    if (source.locked === true) return { ok: false, message: 'That track is locked.' };
    if (targetView?.locked === true) return { ok: false, message: 'That track is locked.' };
    const elementKind = timelineElementKindForClip(clip, elementKinds);
    if (!canPlaceTimelineElement(elementKind, target, elementKinds)) {
      return {
        ok: false,
        message: `${elementKind === 'audio' ? 'Audio' : 'Visual'} elements can only move to compatible ${trackFamilyForElement(elementKind)} tracks.`,
      };
    }
    const selectedIdSet = new Set(selectedIds);
    const selectedEntries = composition.tracks.flatMap((candidateTrack) =>
      candidateTrack.clips
        .filter((candidateClip) => selectedIdSet.has(candidateClip.id))
        .map((candidateClip) => ({ track: candidateTrack, clip: candidateClip })),
    );
    const movingEntries =
      selectedIds.includes(clipId) && selectedEntries.length > 1
        ? selectedEntries
        : [{ track: source, clip }];
    if (movingEntries.some((entry) => tracks.find((view) => view.id === entry.track.id)?.locked)) {
      return { ok: false, message: 'Unlock every selected track before moving the selection.' };
    }
    const verticalMove = targetTrackId !== trackId;
    if (verticalMove && movingEntries.some((entry) => entry.track.id !== trackId)) {
      return {
        ok: false,
        message:
          'Move clips from one source row vertically, or move a multi-row selection horizontally.',
      };
    }
    if (
      verticalMove &&
      movingEntries.some(
        (entry) =>
          !canPlaceTimelineElement(
            timelineElementKindForClip(entry.clip, elementKinds),
            target,
            elementKinds,
          ),
      )
    ) {
      return { ok: false, message: 'A selected group cannot cross the visual/audio boundary.' };
    }
    const landings = planClipLandings({
      members: movingEntries.map((entry) => ({
        clip: entry.clip,
        sourceTrackId: entry.track.id,
        targetTrackId: verticalMove ? targetTrackId : entry.track.id,
      })),
      tracks: composition.tracks,
      anchorClipId: clipId,
      desiredStartUs: newStartUs,
    });
    if (landings === undefined) {
      return { ok: false, message: 'There is no room for the clip there.' };
    }
    const transaction =
      movingEntries.length > 1
        ? buildTimelineClipGroupMoveTransaction({
            compositionId: composition.id,
            moves: landings.map((landing) => ({
              sourceTrackId: landing.sourceTrackId,
              targetTrackId: landing.targetTrackId,
              clipId: landing.clipId,
              newStartUs: landing.startUs,
            })),
          })
        : buildTimelineClipMoveTransaction({
            compositionId: composition.id,
            sourceTrackId: trackId,
            targetTrackId,
            clip,
            targetClips: target.clips,
            newStartUs: landings[0]?.startUs ?? newStartUs,
          });
    if (transaction === undefined) {
      return { ok: false, message: 'There is no room for the clip there.' };
    }
    const unchanged = landings.every(
      (landing) =>
        landing.targetTrackId === landing.sourceTrackId &&
        composition.tracks
          .find((candidate) => candidate.id === landing.sourceTrackId)
          ?.clips.find((candidate) => candidate.id === landing.clipId)?.startUs === landing.startUs,
    );
    return { ok: true, landings, transaction, unchanged };
  };

  const moveClip =
    (trackId: string) =>
    (clipId: string, newStartUs: number, targetTrackId = trackId): boolean => {
      try {
        const plan = planMove(trackId, clipId, newStartUs, targetTrackId);
        setMovePreview(undefined);
        if (plan === undefined) return false;
        if (!plan.ok) {
          showToast?.(plan.message, 'info');
          return false;
        }
        if (plan.unchanged) return false;
        onDispatch(plan.transaction);
        return true;
      } catch {
        return false;
      }
    };

  /** The ghost drawn while a clip is dragged: where it will land, or where it is refused. */
  const previewMove = (
    trackId: string,
    clipId: string,
    newStartUs: number | undefined,
    targetTrackId = trackId,
  ): void => {
    if (newStartUs === undefined) {
      setMovePreview(undefined);
      return;
    }
    try {
      const plan = planMove(trackId, clipId, newStartUs, targetTrackId);
      if (plan === undefined) {
        setMovePreview(undefined);
      } else if (plan.ok) {
        setMovePreview({ landings: plan.landings, refusal: undefined });
      } else {
        const clip = composition.tracks
          .find((candidate) => candidate.id === trackId)
          ?.clips.find((candidate) => candidate.id === clipId);
        setMovePreview({
          landings:
            clip === undefined
              ? []
              : [
                  {
                    clipId,
                    sourceTrackId: trackId,
                    targetTrackId,
                    startUs: Math.max(0, Math.round(newStartUs)),
                    durationUs: clip.durationUs,
                  },
                ],
          refusal: plan.message,
        });
      }
    } catch {
      setMovePreview(undefined);
    }
  };

  /** One rational gesture is one shared history step; a refusal shows its reason. */
  const runEditGesture = (gesture: TimelineEditGesture): boolean => {
    try {
      if (onEditGesture !== undefined) onEditGesture(composition.id, gesture, projectRevisionId);
      else
        onDispatch(
          compileTimelineEditGesture(
            project,
            composition.id,
            gesture,
            visualProject?.assets,
            visualProject,
          ),
        );
      return true;
    } catch (error) {
      showToast?.(errorMessage(error), 'info');
      return false;
    }
  };

  const editClip =
    (trackId: string) =>
    (clipId: string, request: TimelineClipEditRequest): boolean => {
      const track = composition.tracks.find((item) => item.id === trackId);
      const clip = track?.clips.find((item) => item.id === clipId);
      if (track === undefined || clip === undefined) return false;
      if ('deltaUs' in request) {
        const deltaFrames = framesForDurationUs(request.deltaUs, composition.frameRate);
        if (deltaFrames === 0) return false;
        return runEditGesture({ kind: request.kind, trackId, clipId, deltaFrames });
      }
      const frameIndex = nearestFrameIndex(request.timeUs, composition.frameRate);
      if (request.kind === 'ripple') {
        return runEditGesture({
          kind: 'rippleTrim',
          trackId,
          clipId,
          edge: request.edge,
          frameIndex,
        });
      }
      const boundaryUs = request.edge === 'start' ? clip.startUs : clip.startUs + clip.durationUs;
      const neighbour = track.clips.find(
        (item) =>
          item.id !== clip.id &&
          (request.edge === 'start'
            ? item.startUs + item.durationUs === boundaryUs
            : item.startUs === boundaryUs),
      );
      if (neighbour === undefined) {
        showToast?.('Roll needs a clip directly next to this edge.', 'info');
        return false;
      }
      return runEditGesture({
        kind: 'roll',
        trackId,
        leftClipId: request.edge === 'start' ? neighbour.id : clip.id,
        rightClipId: request.edge === 'start' ? clip.id : neighbour.id,
        frameIndex,
      });
    };

  const hasStandaloneTiming = (trackId: string, clip: VideoClip) =>
    visualProject !== undefined &&
    composition.id === project.rootCompositionId &&
    instancePath.length === 0 &&
    !trackFlags.some((flag) => flag.id === trackId && flag.locked) &&
    !project.linkGroups?.some(
      (group) => group.compositionId === composition.id && group.clipIds.includes(clip.id),
    ) &&
    !trimMasks?.[clip.id] &&
    !visualProject.transitions?.some(
      (transition) => transition.leftClipId === clip.id || transition.rightClipId === clip.id,
    ) &&
    (panelContext?.audioState.clips[clip.id]?.sourceAssetId ??
      visualProject.audio?.clips[clip.id]?.sourceAssetId) === undefined;

  const canTrimAuthoredCurve = (trackId: string, clip: Clip) =>
    clip.kind === 'video' && clip.speedCurve !== undefined && hasStandaloneTiming(trackId, clip);

  const trimAssetFor = (trackId: string, clip: Clip) => {
    if (clip.kind !== 'video') return;
    if (clip.speedCurve !== undefined && !canTrimAuthoredCurve(trackId, clip)) return;
    const asset = occurrenceTrimAsset(clip, visualProject?.assets, trimMasks);
    if (asset?.kind !== 'video' && asset?.kind !== 'audio') return;
    if (
      trimAuthority?.({ compositionId: composition.id, trackId, clipId: clip.id }, clip) !==
      'unverified'
    )
      return asset;
  };
  const readTrimKey = (clipId: string) => {
    const live = panelContext?.session?.projectRevisionId;
    if (projectRevisionId !== undefined && live !== undefined && live !== projectRevisionId) return;
    return trimGestureKey(
      {
        project,
        compositionId: composition.id,
        instancePath,
        revision: live ?? projectRevisionId,
        assets: visualProject?.assets,
        masks: trimMasks,
        offline: liveConfirmedMissingAssetIds,
        scope: mediaCacheScope,
      },
      clipId,
    );
  };
  const liveTrimKey = useRef(readTrimKey);
  useLayoutEffect(() => {
    liveTrimKey.current = readTrimKey;
  });
  const rateStretchFor = (trackId: string, clipId: string) => {
    const track = composition.tracks.find((item) => item.id === trackId);
    const clip = track?.clips.find((item) => item.id === clipId);
    const apply = panelContext?.editSpeedCurve;
    if (
      editTool !== 'rate-stretch' ||
      !apply ||
      !track ||
      track.locked ||
      clip?.kind !== 'video' ||
      selectedIds.length !== 1 ||
      selectedIds[0] !== clipId ||
      timelineElementKindForClip(clip, elementKinds) !== 'video' ||
      !hasStandaloneTiming(trackId, clip) ||
      liveConfirmedMissingAssetIds?.has(clip.assetId)
    )
      return;
    const asset = visualProject?.assets[clip.assetId];
    if (!editableSpeedPlacement(clip, asset)) return;
    const readKey = () => {
      const current = readTrimKey(clipId);
      return current === undefined
        ? undefined
        : JSON.stringify([current, replacementOwner.current.selectionRevision]);
    };
    return {
      readKey,
      resolve: (edge: 'start' | 'end', requestedUs: number) =>
        resolveRateStretch(composition, track, clip, asset, edge, requestedUs),
      apply: (result: RateStretchResult) => apply(trackId, clip, result.placement, result.startUs),
    };
  };

  const resolveTrackTrim =
    (trackId: string) =>
    (clip: Clip, edge: 'start' | 'end', requestedUs: number): number => {
      const current = edge === 'start' ? clip.startUs : clip.startUs + clip.durationUs;
      const track = composition.tracks.find((item) => item.id === trackId);
      if (!track || track.locked) return current;
      const allowAuthoredCurve = canTrimAuthoredCurve(trackId, clip);
      // Use the entire track, including clips outside the virtualized viewport.
      let previousEndUs = 0;
      let nextStartUs: number | undefined;
      for (const other of track.clips) {
        if (other.id === clip.id) continue;
        const end = other.startUs + other.durationUs;
        if (end <= clip.startUs) previousEndUs = Math.max(previousEndUs, end);
        else if (other.startUs >= clip.startUs + clip.durationUs)
          nextStartUs = Math.min(nextStartUs ?? other.startUs, other.startUs);
        else return current;
      }
      const child =
        clip.kind === 'composition' ? project.compositions[clip.compositionId] : undefined;
      const incomingTransitionLeadUs = visualProject?.transitions?.reduce(
        (maxLead, transition) =>
          transition.trackId === trackId && transition.rightClipId === clip.id
            ? Math.max(maxLead, transition.durationUs)
            : maxLead,
        0,
      );
      return resolveOrdinaryTrim({
        source:
          clip.kind === 'video' && trimAuthority
            ? (trimAuthority({ compositionId: composition.id, trackId, clipId: clip.id }, clip) ??
              'paired')
            : undefined,
        clip,
        edge,
        requestedUs,
        snapping,
        previousEndUs,
        frameRate: composition.frameRate,
        asset: occurrenceTrimAsset(clip, visualProject?.assets, trimMasks),
        allowAuthoredCurve,
        nextStartUs: allowAuthoredCurve
          ? Math.min(nextStartUs ?? composition.durationUs, composition.durationUs)
          : nextStartUs,
        ...(child === undefined ? {} : { childDurationUs: child.durationUs }),
        ...(incomingTransitionLeadUs ? { incomingTransitionLeadUs } : {}),
      });
    };

  const trimClip =
    (trackId: string) =>
    (clipId: string, edge: 'start' | 'end', timeUs: number): boolean => {
      try {
        const track = composition.tracks.find((item) => item.id === trackId);
        const clip = track?.clips.find((item) => item.id === clipId);
        if (!clip || track?.locked || readTrimKey(clipId) === undefined) return false;
        if (editTool === 'rate-stretch') {
          const stretch = rateStretchFor(trackId, clipId);
          const result = stretch?.resolve(edge, timeUs);
          if (!stretch || !result) return false;
          stretch.apply(result);
          return true;
        }
        const asset = clip.kind === 'video' ? visualProject?.assets[clip.assetId] : undefined;
        const boundaryUs = resolveTrackTrim(trackId)(clip, edge, timeUs);
        const currentUs = edge === 'start' ? clip.startUs : clip.startUs + clip.durationUs;
        if (boundaryUs === currentUs) return false;
        const authority =
          clip.kind === 'video'
            ? trimAuthority?.({ compositionId: composition.id, trackId, clipId }, clip)
            : undefined;
        const authored = authority === 'authored';
        const staticSource =
          clip.kind === 'video' &&
          visualProject !== undefined &&
          (authored
            ? hasStaticTiming(project, clip)
            : asset?.kind === 'image' && canTrimStill(project, visualProject, clip));
        if (authored && !staticSource) return false;
        onDispatch({
          label: `Trim ${edge} ${clipHistoryName(composition.tracks, clipId, assetDisplayNames)}`,
          commands: staticSource
            ? staticTrimCommands(composition.id, trackId, clip, edge, boundaryUs)
            : [trimCommand(composition.id, trackId, clipId, edge, boundaryUs)],
        });
        return true;
      } catch {
        return false;
      }
    };

  const trimClipFrame =
    (trackId: string) =>
    (clipId: string, edge: 'start' | 'end'): boolean => {
      try {
        const track = composition.tracks.find((item) => item.id === trackId);
        const clip = track?.clips.find((item) => item.id === clipId);
        if (
          track === undefined ||
          track.locked ||
          clip?.kind !== 'video' ||
          timelineTrackFamily(track, elementKinds) !== 'visual' ||
          timelineElementKindForClip(clip, elementKinds) !== 'video'
        )
          return false;
        if (editTool === 'rate-stretch') {
          const boundary = edge === 'start' ? clip.startUs : clip.startUs + clip.durationUs;
          const index = frameIndexAtUs(boundary, composition.frameRate);
          const inward =
            edge === 'start'
              ? index + 1
              : index - Number(frameStartUs(index, composition.frameRate) === boundary);
          return (
            inward >= 0 &&
            trimClip(trackId)(clipId, edge, frameStartUs(inward, composition.frameRate))
          );
        }
        // No durable link ownership exists yet, including for different assets.
        // A locked empty audio row can also display this clip's linked audio.
        if (
          composition.tracks.some(
            (item) =>
              (item !== track && item.locked === true) ||
              item.clips.some((other) => other !== clip),
          )
        )
          return false;
        const boundary = edge === 'start' ? clip.startUs : clip.startUs + clip.durationUs;
        const index = frameIndexAtUs(boundary, composition.frameRate);
        const frameIndex =
          edge === 'start'
            ? index + 1
            : index - (frameStartUs(index, composition.frameRate) === boundary ? 1 : 0);
        if (frameIndex < 0 || readTrimKey(clipId) === undefined) return false;
        const target = frameStartUs(frameIndex, composition.frameRate);
        if (resolveTrackTrim(trackId)(clip, edge, target) !== target) return false;
        if (clip.speedCurve !== undefined) return trimClip(trackId)(clipId, edge, target);
        if (visualProject?.assets[clip.assetId]?.kind === 'image') {
          if (!canTrimStill(project, visualProject, clip)) return false;
          return trimClip(trackId)(clipId, edge, target);
        }
        const result = applyFrameTrim(project, composition.id, trackId, clipId, edge, frameIndex);
        onDispatch({
          label: `Trim ${edge} ${clipHistoryName(composition.tracks, clipId, assetDisplayNames)}`,
          commands: result.record.commands,
        });
        return true;
      } catch {
        return false;
      }
    };

  const dispatchMediaPlacements = useCallback(
    (placements: readonly TimelineMediaPlacement[], transaction: CommandTransaction) => {
      if (onMediaPlacement !== undefined) {
        const frame = { width: composition.width, height: composition.height };
        onMediaPlacement(
          placements.map((placement) => ({ ...placement, frame })),
          transaction,
        );
        return;
      }
      for (const placement of placements) onMediaPlaced?.(placement.asset, placement.clipId);
      onDispatch(transaction);
    },
    [composition, onDispatch, onMediaPlaced, onMediaPlacement],
  );
  const dispatchMediaPlacementsRef = useRef(dispatchMediaPlacements);
  dispatchMediaPlacementsRef.current = dispatchMediaPlacements;

  const insertAssetOnTrack = useCallback(
    (
      trackId: string,
      asset: {
        readonly assetId: string;
        readonly kind: string;
        readonly displayName?: string;
        readonly sha256?: string;
        readonly bytes?: number;
        readonly descriptor?: TimelineMediaAsset['descriptor'];
      },
      dropUs: number,
    ): boolean => {
      const liveComposition = compositionRef.current;
      const source = liveComposition.tracks.find((t) => t.id === trackId);
      if (source === undefined) return false;
      if (source.locked === true) return false;
      const elementKind = asset.kind === 'audio' ? 'audio' : 'video';
      if (!canPlaceTimelineElement(elementKind, source, elementKindsRef.current)) {
        showToast?.(
          `${asset.kind === 'audio' ? 'Audio' : 'Visual'} media must be dropped on a compatible ${trackFamilyForElement(elementKind)} track.`,
          'info',
        );
        return false;
      }
      const durationUs = safeAssetDuration(asset);
      const pxPerUs = viewport.pixelsPerSecond / 1_000_000;
      const snapped = snapTimelineTimeUs({
        rawTimeUs: dropUs,
        snapping,
        anchorsUs: getLiveSnapAnchors(),
        frameUs,
        frameRate: liveComposition.frameRate,
        toleranceUs: DEFAULT_SNAP_THRESHOLD_PX / pxPerUs,
      });
      let startUs = Math.max(0, snapped);
      const sorted = [...source.clips].sort((a, b) => a.startUs - b.startUs);
      for (const existing of sorted) {
        const end = existing.startUs + existing.durationUs;
        if (startUs < end && startUs + durationUs > existing.startUs) startUs = end;
      }
      const isAudio = asset.kind === 'audio';
      const clipId = `${isAudio ? 'voice' : 'clip'}-${asset.assetId}-${Date.now()}`;
      const timelineAsset: TimelineMediaAsset = {
        id: asset.assetId,
        kind: isAudio ? 'audio' : asset.kind === 'image' ? 'image' : 'video',
        displayName: asset.displayName ?? asset.assetId,
        ...(asset.sha256 === undefined ? {} : { sha256: asset.sha256 }),
        ...(asset.bytes === undefined ? {} : { bytes: asset.bytes }),
        descriptor: asset.descriptor ?? {},
      };
      dispatchMediaPlacementsRef.current([{ asset: timelineAsset, clipId }], {
        label: `Insert ${asset.displayName ?? 'media'}`,
        commands: [
          {
            type: 'timeline.insertClip',
            payload: {
              compositionId: liveComposition.id,
              trackId,
              clip: {
                id: clipId,
                kind: 'video',
                assetId: asset.assetId,
                startUs,
                durationUs,
                sourceInUs: 0,
              },
            },
          },
        ],
      });
      return true;
    },
    [frameUs, getLiveSnapAnchors, showToast, snapping, viewport.pixelsPerSecond],
  );
  const insertAssetOnTrackRef = useRef(insertAssetOnTrack);
  insertAssetOnTrackRef.current = insertAssetOnTrack;

  /** Create a NEW real track for a dropped asset and place the clip on it. */
  const createTrackFromAssetDrop = useCallback(
    (
      asset: {
        readonly assetId: string;
        readonly kind: string;
        readonly displayName?: string;
        readonly sha256?: string;
        readonly bytes?: number;
        readonly descriptor?: TimelineMediaAsset['descriptor'];
      },
      dropUs: number,
    ): boolean => {
      const liveComposition = compositionRef.current;
      const order =
        liveComposition.tracks.reduce((highest, track) => Math.max(highest, track.order), -1) + 1;
      const family = asset.kind === 'audio' ? 'audio' : 'visual';
      const familyIndex =
        liveComposition.tracks.filter(
          (track) => timelineTrackFamily(track, elementKindsRef.current) === family,
        ).length + 1;
      const trackId = nextProfessionalTrackId(liveComposition.tracks, family);
      const durationUs = safeAssetDuration(asset);
      const pxPerUs = viewport.pixelsPerSecond / 1_000_000;
      const startUs = Math.max(
        0,
        snapTimelineTimeUs({
          rawTimeUs: dropUs,
          snapping,
          anchorsUs: getLiveSnapAnchors(),
          frameUs,
          frameRate: liveComposition.frameRate,
          toleranceUs: DEFAULT_SNAP_THRESHOLD_PX / pxPerUs,
        }),
      );
      const clipId = `${family === 'audio' ? 'voice' : 'clip'}-${asset.assetId}-${Date.now()}`;
      const timelineAsset: TimelineMediaAsset = {
        id: asset.assetId,
        kind: asset.kind === 'audio' ? 'audio' : asset.kind === 'image' ? 'image' : 'video',
        displayName: asset.displayName ?? asset.assetId,
        ...(asset.sha256 === undefined ? {} : { sha256: asset.sha256 }),
        ...(asset.bytes === undefined ? {} : { bytes: asset.bytes }),
        descriptor: asset.descriptor ?? {},
      };
      dispatchMediaPlacementsRef.current([{ asset: timelineAsset, clipId }], {
        label: `Add ${asset.displayName ?? 'media'}`,
        commands: [
          {
            type: 'timeline.addTrack',
            payload: {
              compositionId: liveComposition.id,
              track: {
                id: trackId,
                kind: 'video',
                family,
                name: professionalTrackName(family, familyIndex),
                order,
                enabled: true,
                clips: [],
              },
            },
          },
          {
            type: 'timeline.insertClip',
            payload: {
              compositionId: liveComposition.id,
              trackId,
              clip: {
                id: clipId,
                kind: 'video',
                assetId: asset.assetId,
                startUs,
                durationUs,
                sourceInUs: 0,
              },
            },
          },
        ],
      });
      return true;
    },
    [frameUs, getLiveSnapAnchors, snapping, viewport.pixelsPerSecond],
  );
  const createTrackFromAssetDropRef = useRef(createTrackFromAssetDrop);
  createTrackFromAssetDropRef.current = createTrackFromAssetDrop;

  const resolveAuthoritativeDropAsset = useCallback(
    <
      T extends {
        readonly assetId: string;
        readonly kind: string;
        readonly displayName?: string;
        readonly sha256?: string;
        readonly bytes?: number;
        readonly descriptor?: TimelineMediaAsset['descriptor'];
      },
    >(
      candidate: T,
    ):
      | T
      | {
          readonly assetId: string;
          readonly kind: 'video' | 'audio' | 'image';
          readonly displayName: string;
          readonly sha256?: string;
          readonly bytes?: number;
          readonly descriptor?: TimelineMediaAsset['descriptor'];
        } => {
      const saved = visualProjectRef.current?.assets[candidate.assetId];
      if (
        saved === undefined ||
        (saved.kind !== 'video' && saved.kind !== 'audio' && saved.kind !== 'image')
      ) {
        return candidate;
      }
      return {
        assetId: saved.id,
        kind: saved.kind,
        displayName: saved.displayName,
        ...(saved.sha256 === undefined ? {} : { sha256: saved.sha256 }),
        ...(saved.bytes === undefined ? {} : { bytes: saved.bytes }),
        ...(saved.descriptor === undefined ? {} : { descriptor: saved.descriptor }),
      };
    },
    [],
  );

  const deliverHtmlDraggedAssetDrop = useCallback(
    (
      asset: {
        readonly assetId: string;
        readonly kind: string;
        readonly displayName?: string;
        readonly sha256?: string;
        readonly bytes?: number;
        readonly descriptor?: TimelineMediaAsset['descriptor'];
      },
      placeResolved: (resolvedAsset: {
        readonly assetId: string;
        readonly kind: string;
        readonly displayName?: string;
        readonly sha256?: string;
        readonly bytes?: number;
        readonly descriptor?: TimelineMediaAsset['descriptor'];
      }) => boolean,
    ) => {
      const reportPlacementError = (error: unknown) => {
        if (!mountedRef.current) return;
        showToastRef.current?.(
          `Failed to add media to the timeline: ${
            error instanceof Error ? error.message : String(error)
          }`,
          'error',
        );
      };
      const placeAuthoritative = (candidate: {
        readonly assetId: string;
        readonly kind: string;
        readonly displayName?: string;
        readonly sha256?: string;
        readonly bytes?: number;
        readonly descriptor?: TimelineMediaAsset['descriptor'];
      }): boolean => placeResolved(resolveAuthoritativeDropAsset(candidate));

      const existingProjectRecord = visualProjectRef.current?.assets[asset.assetId];
      const isVerifiedProjectAsset =
        !LIBRARY_CATALOG_ASSET_ID_PATTERN.test(asset.assetId) &&
        existingProjectRecord !== undefined &&
        (existingProjectRecord.kind === 'video' ||
          existingProjectRecord.kind === 'audio' ||
          existingProjectRecord.kind === 'image') &&
        missingAssetIds?.has(asset.assetId) !== true &&
        liveConfirmedMissingAssetIds?.has(asset.assetId) !== true;

      if (isVerifiedProjectAsset) {
        try {
          placeAuthoritative(asset);
        } catch (error) {
          reportPlacementError(error);
        }
        return;
      }

      if (
        !folderProjectBound &&
        !isDesktopHost() &&
        onResolveHtmlDraggedAssetForPlacement === undefined
      ) {
        try {
          placeAuthoritative(asset);
        } catch (error) {
          reportPlacementError(error);
        }
        return;
      }

      if (onResolveHtmlDraggedAssetForPlacement === undefined) {
        if (
          LIBRARY_CATALOG_ASSET_ID_PATTERN.test(asset.assetId) ||
          (folderProjectBound &&
            visualProjectRef.current !== undefined &&
            existingProjectRecord === undefined)
        ) {
          showToastRef.current?.(
            'Unable to verify the asset library item. Refresh the Assets panel and try again.',
            'error',
          );
          return;
        }
        try {
          placeAuthoritative(asset);
        } catch (error) {
          reportPlacementError(error);
        }
        return;
      }

      const compositionIdAtDrop = compositionRef.current.id;
      const instancePathKeyAtDrop = JSON.stringify(instancePathRef.current);
      let committedInQueue = false;
      const commitHtmlDraggedDrop = async (
        resolution: Extract<LibraryPlacementResolution, { kind: 'resolved' | 'passthrough' }>,
      ) => {
        committedInQueue = true;
        const isCancelled = () =>
          !mountedRef.current ||
          surfaceAbortRef.current.signal.aborted ||
          resolution.fence?.signal?.aborted === true;
        const isDropCurrent = () =>
          !isCancelled() &&
          compositionRef.current.id === compositionIdAtDrop &&
          JSON.stringify(instancePathRef.current) === instancePathKeyAtDrop &&
          (resolution.fence === undefined || resolution.fence.isCurrent());
        if (!isDropCurrent()) {
          if (resolution.kind === 'resolved') {
            await resolution.rollbackAttachment?.();
          }
          return;
        }
        if (resolution.kind === 'passthrough') {
          if (folderProjectBound && LIBRARY_CATALOG_ASSET_ID_PATTERN.test(asset.assetId)) {
            showToastRef.current?.(
              'Unable to verify the asset library item. Refresh the Assets panel and try again.',
              'error',
            );
            return;
          }
          const passthroughCandidate =
            resolution.verifiedAsset === undefined
              ? asset
              : {
                  assetId: resolution.verifiedAsset.id,
                  kind: resolution.verifiedAsset.kind,
                  displayName: resolution.verifiedAsset.displayName,
                  sha256: resolution.verifiedAsset.sha256,
                  bytes: resolution.verifiedAsset.bytes,
                  descriptor: resolution.verifiedAsset.descriptor,
                };
          try {
            await resolution.prepareAttachment?.();
            if (!isDropCurrent()) return;
            placeAuthoritative(passthroughCandidate);
          } catch (error) {
            if (isCancelled()) return;
            reportPlacementError(error);
          }
          return;
        }
        try {
          await resolution.prepareAttachment?.();
          if (!isDropCurrent()) {
            await resolution.rollbackAttachment?.();
            return;
          }
          const placed = placeAuthoritative({
            assetId: resolution.asset.id,
            kind: resolution.asset.kind,
            displayName: resolution.asset.displayName,
            sha256: resolution.asset.sha256,
            bytes: resolution.asset.bytes,
            descriptor: resolution.asset.descriptor,
          });
          if (placed) resolution.markAttached?.();
          else await resolution.rollbackAttachment?.();
        } catch (error) {
          await resolution.rollbackAttachment?.();
          if (isCancelled()) return;
          reportPlacementError(error);
        }
      };
      Promise.resolve(
        onResolveHtmlDraggedAssetForPlacement(
          asset.assetId,
          {
            isCurrent: () => mountedRef.current,
            signal: surfaceAbortRef.current.signal,
          },
          commitHtmlDraggedDrop,
        ),
      )
        .then(async (resolution) => {
          if (resolution.kind === 'aborted') return;
          if (!committedInQueue) {
            await commitHtmlDraggedDrop(resolution);
          }
        })
        .catch(reportPlacementError);
    },
    [
      folderProjectBound,
      liveConfirmedMissingAssetIds,
      missingAssetIds,
      onResolveHtmlDraggedAssetForPlacement,
      resolveAuthoritativeDropAsset,
    ],
  );

  const dispatchSplit = (trackId: string, clipId: string) => {
    dispatchSplitAt(trackId, clipId, playheadUs);
  };

  const addTrack = (family: ProfessionalTrackFamily) => {
    const familyIndex =
      composition.tracks.filter((track) => timelineTrackFamily(track, elementKinds) === family)
        .length + 1;
    const trackId = nextProfessionalTrackId(composition.tracks, family);
    if (family === 'audio') {
      // BUG-P14-JC-08: Audio tracks use ascending NLE order (A1 = 0, A2 = 1, ...).
      // Append at maxAudioOrder + 1 so Audio 1's order is never overwritten or bumped.
      const audioTracks = composition.tracks.filter(
        (track) => timelineTrackFamily(track, elementKinds) === 'audio',
      );
      const maxAudioOrder = audioTracks.reduce((max, track) => Math.max(max, track.order), -1);
      onDispatch({
        label: 'Add audio track',
        commands: [
          {
            type: 'timeline.addTrack',
            payload: {
              compositionId: composition.id,
              track: {
                id: trackId,
                kind: 'video',
                family: 'audio',
                name: professionalTrackName('audio', familyIndex),
                order: maxAudioOrder + 1,
                enabled: true,
                clips: [],
              },
            },
          },
        ],
      });
      return;
    }
    const order =
      composition.tracks.reduce((highest, track) => Math.max(highest, track.order), -1) + 1;
    onDispatch({
      label: 'Add visual track',
      commands: [
        {
          type: 'timeline.addTrack',
          payload: {
            compositionId: composition.id,
            track: {
              id: trackId,
              kind: 'video',
              family,
              name: professionalTrackName(family, familyIndex),
              order,
              enabled: true,
              clips: [],
            },
          },
        },
      ],
    });
  };

  const dispatchDuplicate = (trackId: string, clip: Clip) => {
    const source = composition.tracks.find((t) => t.id === trackId);
    if (source === undefined || source.locked === true) return;
    // The history entry names the clip by its media name, never by its id.
    const mediaName = 'assetId' in clip ? assetDisplayNames?.[clip.assetId] : undefined;
    const clipName = clipNameWithoutExtension(mediaName ?? '') || 'clip';
    onDispatch({
      label: `Duplicate ${clipName}`,
      commands: [
        duplicateClipCommand(
          composition.id,
          trackId,
          clip,
          source.clips.map((c) => ({
            id: c.id,
            startUs: c.startUs,
            durationUs: c.durationUs,
          })),
          `${clip.id}-copy-${Date.now()}`,
        ),
      ],
    });
  };

  const visualRunwayNeeded = !tracks.some(
    (track) => track.family === 'visual' && track.visible && !track.locked,
  );
  const audioRunwayNeeded = !tracks.some(
    (track) => track.family === 'audio' && track.visible && !track.locked,
  );
  const agentPreviewDiffs = useMemo(
    () =>
      agentPreview === undefined
        ? []
        : diffAgentTimeline(agentPreview.canonical, agentPreview.preview),
    [agentPreview],
  );
  const agentTrackLayouts = useMemo(() => {
    let topPx = visualRunwayNeeded ? 48 : 0;
    return visible.map((track) => {
      const baseHeightPx = timelineTrackRowHeightPx(track);
      const heightPx =
        timelineTrackDensity === 'small' ? Math.round(baseHeightPx * 0.5) : baseHeightPx;
      const layout = { trackId: track.id, topPx, heightPx };
      topPx += heightPx;
      return layout;
    });
  }, [timelineTrackDensity, visible, visualRunwayNeeded]);
  const agentPreviewActuallyRenderable = useMemo(
    () =>
      agentPreview !== undefined &&
      agentPreviewSurfaceVisible &&
      activeCompositionId === project.rootCompositionId &&
      hasRenderableAgentTimelineOverlay(agentPreviewDiffs, agentTrackLayouts),
    [
      activeCompositionId,
      agentPreview,
      agentPreviewSurfaceVisible,
      agentPreviewDiffs,
      agentTrackLayouts,
      project.rootCompositionId,
    ],
  );
  useEffect(() => {
    // This fires only after React committed an overlay with at least one
    // concrete staged visual. It is observational: the callback cannot
    // mutate the timeline or authorize the staged change.
    if (agentPreview !== undefined && agentPreviewActuallyRenderable)
      onAgentPreviewRendered?.(agentPreview.runId, agentPreview.bundleVersion);
  }, [agentPreview, agentPreviewActuallyRenderable, onAgentPreviewRendered]);
  const handleRunwayDrop = useCallback(
    (
      asset: {
        assetId: string;
        kind: string;
        displayName?: string;
        descriptor?: { durationUs?: number };
      },
      clientX: number,
      rect: DOMRect,
    ) => {
      const dropUs = timelineDropTimeAt(clientX, rect);
      deliverHtmlDraggedAssetDrop(asset, (resolved) =>
        createTrackFromAssetDropRef.current(resolved, dropUs),
      );
    },
    [deliverHtmlDraggedAssetDrop, timelineDropTimeAt],
  );

  const dispatchDelete = (trackId: string, clipId: string) => {
    const plan = buildTimelineRippleDeletePlan({ composition, trackId, clipId, tracks });
    if (!plan.ok) {
      showToast?.(plan.reason, 'info');
      return;
    }
    onDispatch(plan.transaction);
  };

  const dispatchDeleteSelection = useCallback(() => {
    const plan = buildTimelineDeletePlan({ composition, selectedIds, tracks });
    if (!plan.ok) {
      showToast?.(plan.reason, 'info');
      return;
    }
    onDispatch(plan.transaction);
    onClearSelection();
  }, [composition, onClearSelection, onDispatch, selectedIds, showToast, tracks]);

  const reorderTrack = useCallback(
    (sourceTrackId: string, targetTrackId: string) => {
      const transaction = buildTimelineTrackReorderTransaction({
        compositionId: composition.id,
        tracks: composition.tracks,
        sourceTrackId,
        targetTrackId,
        elementKinds,
      });
      if (transaction === undefined) {
        showToast?.('Tracks can only be reordered within their visual or audio stack.', 'info');
        return;
      }
      onDispatch(transaction);
    },
    [composition.id, composition.tracks, elementKinds, onDispatch, showToast],
  );

  const overflowItems: readonly ActionOverflowMenuItem[] = [
    {
      id: 'marker',
      label: 'Add Marker',
      onSelect: () => onAddMarker?.(playheadUs, nextTimelineMarkerLabel(markers)),
      disabled: onAddMarker === undefined,
      disabledReason: 'Markers are unavailable in this view.',
    },
    {
      id: 'duplicate',
      label: 'Duplicate',
      onSelect: () => {
        if (selected !== undefined) dispatchDuplicate(selected.track.id, selected.clip);
      },
      disabled: !canDuplicate,
      disabledReason: 'Select an unlocked clip first.',
    },
    {
      id: 'delete',
      label: selectedMarkerId !== undefined ? 'Remove Marker' : 'Ripple Delete',
      onSelect: () => {
        if (selectedMarkerId !== undefined) removeMarker(selectedMarkerId);
        else if (selected !== undefined) dispatchDelete(selected.track.id, selected.clip.id);
      },
      disabled: !canDelete && selectedMarkerId === undefined,
      disabledReason: 'Select an unlocked clip first.',
      destructive: true,
    },
    {
      id: 'zoom-out',
      label: 'Zoom out',
      onSelect: () =>
        applyZoom(
          stepZoomPixelsPerSecond(
            viewport.pixelsPerSecond,
            'out',
            zoomBounds.minPps,
            zoomBounds.maxPps,
          ),
        ),
    },
    {
      id: 'zoom-in',
      label: 'Zoom in',
      onSelect: () =>
        applyZoom(
          stepZoomPixelsPerSecond(
            viewport.pixelsPerSecond,
            'in',
            zoomBounds.minPps,
            zoomBounds.maxPps,
          ),
        ),
    },
    {
      id: 'flow',
      label: dataLanesOpen ? 'Hide Data Lanes' : 'Show Data Lanes',
      onSelect: () => setDataLanesOpen((open) => !open),
      disabled: dataLanes === undefined,
      disabledReason: 'Data lanes are unavailable in this workspace.',
    },
  ];

  const dispatchFreeze = (trackId: string, clipId: string) => {
    if (composition.tracks.find((track) => track.id === trackId)?.locked === true) return;
    if (isCompoundView) {
      showToast?.(
        'Freeze is unavailable inside a merged timeline because its parent timing is fixed.',
        'info',
      );
      return;
    }
    const freezeTrack = composition.tracks.find((track) => track.id === trackId);
    if (freezeTrack !== undefined && trackOnFrameGrid(freezeTrack.clips, composition.frameRate)) {
      runEditGesture({
        kind: 'freeze',
        trackId,
        clipId,
        frameIndex: nearestFrameIndex(playheadUs, composition.frameRate),
        holdFrames: Math.max(1, framesForDurationUs(DEFAULT_FREEZE_HOLD_US, composition.frameRate)),
        freezeClipId: `${clipId}-freeze-${playheadUs}`,
        rightClipId: `${clipId}-right-${playheadUs}`,
      });
      return;
    }
    onDispatch({
      label: `Freeze ${clipHistoryName(composition.tracks, clipId, assetDisplayNames)}`,
      commands: [
        freezeFrameCommand(
          composition.id,
          trackId,
          clipId,
          playheadUs,
          `${clipId}-freeze-${playheadUs}`,
          `${clipId}-right-${playheadUs}`,
        ),
      ],
    });
  };

  const dispatchReverse = (trackId: string, clipId: string) => {
    if (composition.tracks.find((track) => track.id === trackId)?.locked === true) return;
    onDispatch({
      label: `Reverse ${clipHistoryName(composition.tracks, clipId, assetDisplayNames)}`,
      commands: [toggleClipReverseCommand(composition.id, trackId, clipId)],
    });
    showToast?.(
      'Reverse video applied. The Program Monitor previews it silently; export reverses its audio.',
      'info',
    );
  };

  const dispatchMerge = () => {
    if (!mergeSelection.eligible) {
      showToast?.(mergeSelection.reason, 'info');
      return;
    }
    const token = Date.now();
    const compoundCompositionId = `${composition.id}-compound-${token}`;
    const compoundClipId = `compound-${token}`;
    onDispatch({
      label: `Merge ${mergeSelection.clipIds.length} clips`,
      commands: [
        createCompoundCommand(
          composition.id,
          mergeSelection.trackId,
          mergeSelection.clipIds,
          compoundCompositionId,
          compoundClipId,
          `Merged ${mergeSelection.clipIds.length} clips`,
        ),
      ],
    });
    onClearSelection();
    showToast?.('Merged clips. Double-click the merged clip to edit its timeline.', 'success');
  };

  const dispatchRate = (trackId: string, clipId: string, playbackRate: number) => {
    if (isCompoundView) {
      showToast?.(
        'Constant speed changes are unavailable inside a merged timeline because its parent timing is fixed.',
        'info',
      );
      return;
    }
    const track = composition.tracks.find((t) => t.id === trackId);
    if (track?.locked === true) return;
    const clip = track?.clips.find((c) => c.id === clipId);
    const fromFreeze = clip?.kind === 'video' && normalizePlaybackRate(clip.playbackRate) === 0;
    if (
      track !== undefined &&
      clip?.kind === 'video' &&
      !fromFreeze &&
      clip.timeRemap === undefined &&
      trackOnFrameGrid(track.clips, composition.frameRate)
    ) {
      runEditGesture({ kind: 'speed', trackId, clipId, playbackRate });
      return;
    }
    onDispatch({
      label: `Speed ${clipHistoryName(composition.tracks, clipId, assetDisplayNames)} → ${playbackRate}×`,
      commands: [
        {
          type: 'timeline.setClipRate',
          payload: {
            compositionId: composition.id,
            trackId,
            clipId,
            playbackRate,
            preserveSourceRange: !fromFreeze,
          },
        },
      ],
    });
  };

  const dpr = useDevicePixelRatio();
  const previousMajorUnitsRef = useRef<number | undefined>(undefined);
  const previousRateKeyRef = useRef<string | undefined>(undefined);
  const pendingZoomScrollRef = useRef<{
    readonly targetPps: number;
    readonly scrollLeft: number;
  } | null>(null);

  const laneViewportWidthPx = timelineContentWidthPx(tracksViewportWidthPx, trackGutterWidthPx);
  const zoomBounds = useMemo(
    () =>
      computeTimelineZoomBounds({
        timelineDurationUs,
        fitContentDurationUs,
        laneViewportWidthPx,
        frameRate: composition.frameRate,
        currentPixelsPerSecond: viewport.pixelsPerSecond,
      }),
    [
      timelineDurationUs,
      fitContentDurationUs,
      laneViewportWidthPx,
      composition.frameRate,
      viewport.pixelsPerSecond,
    ],
  );
  const maxZoom = zoomBounds.maxPps;
  useEffect(() => {
    if (viewport.pixelsPerSecond > maxZoom)
      onViewportChange({ ...viewport, pixelsPerSecond: maxZoom });
  }, [maxZoom, viewport, onViewportChange]);

  const zeroOriginViewport = useMemo<TimelineViewport>(
    () => ({ originUs: 0, pixelsPerSecond: viewport.pixelsPerSecond }),
    [viewport.pixelsPerSecond],
  );
  const contentWidthPx = timeToPixel(timelineDurationUs, zeroOriginViewport);
  const endPaddingPx = computeZoomRunwayPaddingPx({
    autoFit,
    laneViewportWidthPx,
    pixelsPerSecond: viewport.pixelsPerSecond,
    minPps: zoomBounds.minPps,
    maxPps: zoomBounds.maxPps,
    contentWidthPx,
    basePaddingPx: TIMELINE_END_PADDING_PX,
  });
  const laneWidthPx = Math.max(64, contentWidthPx + endPaddingPx);
  const playheadLanePx = snapPixelToDeviceGrid(timeToPixel(playheadUs, zeroOriginViewport), dpr);
  playheadLanePxRef.current = playheadLanePx;
  // The track titles are sticky on the left. A playhead scrolled behind them is hidden
  // rather than drawn across the titles. Managed imperatively so React never desyncs onScroll.
  useLayoutEffect(() => {
    syncScrollImperativeDom(scrollRef.current?.scrollLeft ?? tracksScrollLeftRef.current);
  }, [playheadLanePx, syncScrollImperativeDom, tracksScrollLeft]);

  const frameRateKey = `${composition.frameRate.num}/${composition.frameRate.den}`;
  const rulerConfig = useMemo(() => {
    const previousMajorUnits =
      previousRateKeyRef.current === frameRateKey ? previousMajorUnitsRef.current : undefined;
    return resolveAdaptiveRulerConfig({
      pixelsPerSecond: viewport.pixelsPerSecond,
      frameRate: composition.frameRate,
      ...(previousMajorUnits === undefined ? {} : { previousMajorUnits }),
    });
  }, [viewport.pixelsPerSecond, composition.frameRate, frameRateKey]);
  useLayoutEffect(() => {
    previousRateKeyRef.current = frameRateKey;
    previousMajorUnitsRef.current = rulerConfig.majorUnits;
  }, [frameRateKey, rulerConfig.majorUnits]);

  const rulerTicks = useMemo(
    () =>
      buildPrecisionRulerTicks({
        durationUs: timelineDurationUs,
        pixelsPerSecond: viewport.pixelsPerSecond,
        frameRate: composition.frameRate,
        config: rulerConfig,
        devicePixelRatio: dpr,
        visiblePx: { left: tracksScrollLeft, width: tracksViewportWidthPx || 1920 },
      }),
    [
      timelineDurationUs,
      viewport.pixelsPerSecond,
      composition.frameRate,
      rulerConfig,
      dpr,
      tracksScrollLeft,
      tracksViewportWidthPx,
    ],
  );

  const seekFromLane = (event: React.PointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const localX = event.clientX - rect.left;
    const pxPerUs = viewport.pixelsPerSecond / 1_000_000;
    const rawTimeUs = pixelToTime(localX, zeroOriginViewport);
    const timeUs = snapTimelineTimeUs({
      rawTimeUs,
      snapping,
      anchorsUs: getLiveSnapAnchors(),
      frameUs,
      frameRate: composition.frameRate,
      toleranceUs: DEFAULT_SNAP_THRESHOLD_PX / pxPerUs,
    });
    onSeek(Math.min(timelineDurationUs, Math.max(0, timeUs)));
  };

  const applyZoom = (nextPps: number, anchorClientX?: number) => {
    onAutoFitChange(false);
    const scroller = scrollRef.current;
    const scrollClientW = scroller?.clientWidth ?? 0;
    const laneW = laneMeasureRef.current?.clientWidth ?? 0;
    const effectiveLaneW =
      timelineContentWidthPx(scrollClientW, trackGutterWidthPx) || laneW || scrollClientW;
    const bounds = computeTimelineZoomBounds({
      timelineDurationUs,
      fitContentDurationUs,
      laneViewportWidthPx: effectiveLaneW,
      frameRate: composition.frameRate,
      currentPixelsPerSecond: viewport.pixelsPerSecond,
    });
    const clamped = Math.min(bounds.maxPps, Math.max(bounds.minPps, nextPps));
    if (
      scroller !== null &&
      scroller.clientWidth > trackGutterWidthPx &&
      Math.abs(clamped - viewport.pixelsPerSecond) > 1e-9
    ) {
      const laneWidth = scroller.clientWidth - trackGutterWidthPx;
      const anchorLaneX =
        anchorClientX === undefined
          ? undefined
          : Math.max(
              0,
              Math.min(
                laneWidth,
                anchorClientX - scroller.getBoundingClientRect().left - trackGutterWidthPx,
              ),
            );
      const scrollLeft = computeAnchoredZoomScrollLeft({
        currentScrollLeft: scroller.scrollLeft,
        currentPps: viewport.pixelsPerSecond,
        nextPps: clamped,
        laneViewportWidthPx: laneWidth,
        playheadUs,
        ...(anchorLaneX === undefined ? {} : { anchorLaneX }),
      });
      pendingZoomScrollRef.current = { targetPps: clamped, scrollLeft };
      tracksScrollLeftRef.current = scrollLeft;
      lastCommittedBucketRef.current = scrollLeft;
      setTracksScrollLeft(scrollLeft);
    } else {
      pendingZoomScrollRef.current = null;
    }
    onViewportChange({ ...viewport, pixelsPerSecond: clamped });
  };

  useLayoutEffect(() => {
    const pending = pendingZoomScrollRef.current;
    if (pending === null) return;
    if (Math.abs(viewport.pixelsPerSecond - pending.targetPps) > 1e-6) return;
    pendingZoomScrollRef.current = null;
    const scroller = scrollRef.current;
    if (scroller === null) return;
    scroller.scrollLeft = pending.scrollLeft;
    tracksScrollLeftRef.current = scroller.scrollLeft;
    lastCommittedBucketRef.current = scroller.scrollLeft;
    scroller.style.setProperty('--timeline-scroll-left', `${scroller.scrollLeft}px`);
    syncScrollImperativeDom(scroller.scrollLeft);
    setTracksScrollLeft((prev) =>
      Math.abs(prev - scroller.scrollLeft) < 0.5 ? prev : scroller.scrollLeft,
    );
  }, [syncScrollImperativeDom, viewport.pixelsPerSecond]);

  const applyZoomRef = useRef(applyZoom);
  applyZoomRef.current = applyZoom;
  const viewportPpsRef = useRef(viewport.pixelsPerSecond);
  viewportPpsRef.current = viewport.pixelsPerSecond;

  useEffect(() => {
    const scroller = scrollRef.current;
    if (scroller === null) return;
    let pendingDeltaY = 0;
    let latestClientX = 0;
    let rafId: number | undefined;

    const flush = () => {
      rafId = undefined;
      const deltaY = pendingDeltaY;
      pendingDeltaY = 0;
      const factor = wheelDeltaToZoomFactor(deltaY, 0);
      if (Math.abs(factor - 1) <= 1e-9) return;
      applyZoomRef.current(viewportPpsRef.current * factor, latestClientX);
    };

    const handleWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      pendingDeltaY += normalizeWheelDeltaY(event.deltaY, event.deltaMode);
      latestClientX = event.clientX;
      if (rafId === undefined) {
        rafId = requestAnimationFrame(flush);
      }
    };

    scroller.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      scroller.removeEventListener('wheel', handleWheel);
      if (rafId !== undefined) cancelAnimationFrame(rafId);
    };
  }, []);

  const fitToWidth = () => {
    pendingZoomScrollRef.current = null;
    onAutoFitChange(true);
    const scrollClientW = scrollRef.current?.clientWidth ?? 0;
    const laneW = laneMeasureRef.current?.clientWidth ?? 0;
    const width =
      timelineContentWidthPx(scrollClientW, trackGutterWidthPx) || laneW || scrollClientW;
    if (width > 0) {
      onViewportChange({
        ...viewport,
        pixelsPerSecond: fitPixelsPerSecond(fitContentDurationUs, width),
      });
    }
    if (scrollRef.current !== null) {
      scrollRef.current.scrollLeft = 0;
      tracksScrollLeftRef.current = 0;
      lastCommittedBucketRef.current = 0;
      scrollRef.current.style.setProperty('--timeline-scroll-left', '0px');
      syncScrollImperativeDom(0);
      setTracksScrollLeft(0);
    }
  };

  const openClipMenu = (trackId: string, clip: Clip, clientX: number, clientY: number) => {
    const fullTrack = composition.tracks.find((t) => t.id === trackId);

    const ctx: CommandContext = {
      project,
      compositionId: composition.id,
      playheadUs,
      selectedClip: fullTrack ? { track: fullTrack, clip } : undefined,
      selectedTrackIds: [trackId],
    };

    const trackIsLocked = tracks.find((candidate) => candidate.id === trackId)?.locked === true;
    const items = buildClipContextMenu(
      ctx,
      (cmd) => {
        if (cmd) {
          switch (cmd.type) {
            case 'timeline.splitClip':
              dispatchSplit(cmd.payload.trackId, cmd.payload.clipId);
              break;
            case 'timeline.duplicateClip':
              dispatchDuplicate(cmd.payload.trackId, clip);
              break;
            case 'timeline.removeClip':
              dispatchDelete(cmd.payload.trackId, cmd.payload.clipId);
              break;
            case 'timeline.freezeFrame':
              dispatchFreeze(cmd.payload.trackId, cmd.payload.clipId);
              break;
            case 'timeline.toggleClipReverse':
              dispatchReverse(cmd.payload.trackId, cmd.payload.clipId);
              break;
            case 'timeline.setClipRate':
              dispatchRate(cmd.payload.trackId, cmd.payload.clipId, cmd.payload.playbackRate);
              break;
          }
        }
      },
      trackIsLocked,
      {
        copy: () => copyClipIds(clipIdsFor(clip.id)),
        cut: () => cutClipIds(clipIdsFor(clip.id)),
      },
      clip.kind !== 'video' ||
        timelineElementKindForClip(clip, elementKinds) !== 'video' ||
        isCompoundView ||
        panelContext === undefined
        ? undefined
        : () => {
            void (async () => {
              const session = panelContext.session;
              const initialComposition = session.timelineProject.compositions[composition.id];
              const initialTrack = initialComposition?.tracks.find(
                (candidate) => candidate.id === trackId,
              );
              const initialClip = initialTrack?.clips.find((candidate) => candidate.id === clip.id);
              if (initialClip?.kind !== 'video') {
                panelContext.showToast('The selected video clip is no longer available.', 'error');
                return;
              }
              if (initialClip.timeRemap !== undefined) {
                panelContext.showToast(
                  'Audio detach does not support custom time remaps yet.',
                  'info',
                );
                return;
              }
              const assetKey = mediaCacheScope.assetKey(initialClip.assetId);
              const blob = await loadTimelineAssetBlob(
                mediaCacheScope,
                initialClip.assetId,
                panelContext.loadProjectAssetBlob,
              );
              if (mediaCacheScope.assetKey(initialClip.assetId) !== assetKey) {
                panelContext.showToast(
                  'The source changed before audio could be detached.',
                  'info',
                );
                return;
              }
              const peaks =
                blob === undefined
                  ? undefined
                  : await getCachedWaveformPeaks(mediaCacheScope, initialClip.assetId, (signal) =>
                      decodeTimelineWaveform(blob, signal),
                    );
              if (mediaCacheScope.assetKey(initialClip.assetId) !== assetKey) {
                panelContext.showToast(
                  'The source changed before audio could be detached.',
                  'info',
                );
                return;
              }
              if (peaks === undefined || peaks.length === 0) {
                panelContext.showToast('This video has no readable audio stream.', 'info');
                return;
              }
              const liveProject = session.timelineProject;
              const liveComposition = liveProject.compositions[composition.id];
              if (liveComposition === undefined) {
                panelContext.showToast(
                  'The timeline changed before audio could be detached.',
                  'error',
                );
                return;
              }
              const lockedTrackIds = new Set(
                tracks.filter((candidate) => candidate.locked).map((candidate) => candidate.id),
              );
              const mutedTrackIds = new Set(
                tracks.filter((candidate) => candidate.muted).map((candidate) => candidate.id),
              );
              const liveAudio = audioStateFromProject(session.visualProject);
              const plan = buildAudioDetachPlan({
                project: liveProject,
                compositionId: composition.id,
                sourceTrackId: trackId,
                sourceClipId: clip.id,
                expectedClip: initialClip,
                audio: liveAudio,
                hasAudio: true,
                lockedTrackIds,
                mutedTrackIds,
              });
              if (!plan.ok) {
                const messages = {
                  stale: 'The selected clip changed before audio could be detached.',
                  locked: 'Unlock the source track before detaching audio.',
                  'missing-audio': 'This video has no readable audio stream.',
                  unsupported:
                    'This clip uses a custom time remap or replacement audio source, which detach does not support yet.',
                  'already-detached': 'This clip already has a detached audio clip.',
                  'no-audio-track': 'Unlock an audio track before detaching audio.',
                } as const;
                panelContext.showToast(messages[plan.reason], 'info');
                return;
              }
              panelContext.dispatchTimelineAndProjectAudio(
                'Detach embedded audio',
                plan.transaction,
                session.visualProject,
                plan.audio,
              );
              panelContext.showToast('Embedded audio detached.', 'success');
            })().catch(() =>
              panelContext.showToast('Audio detach could not be completed.', 'error'),
            );
          },
    );
    // A locked lane must reject every timeline mutation, including mutations
    // reached through a context menu rather than pointer drag/trim. Keep the
    // choices visible with disabled semantics so the reason is discoverable.
    const mutationItems = trackIsLocked
      ? items.map((item) => (item.action === undefined ? item : { ...item, disabled: true }))
      : items;
    // A compound's parent clip defines its root-visible duration. Until a
    // nested ripple/parent-resize command exists, reject actions which can
    // lengthen the child and make its tail silently unplayable in the monitor
    // or export. Reverse remains safe because it preserves duration.
    const fixedWindowItems = isCompoundView
      ? mutationItems.map((item) =>
          item.label === 'Freeze frame at playhead' || item.label === 'Set playback rate…'
            ? { ...item, disabled: true }
            : item,
        )
      : mutationItems;

    // ContextMenu renders a divider entry as a separator only. Keep it as a
    // distinct item so the following action stays visible and keyboardable.
    const mergeItem: ContextMenuItem =
      mergeSelection.eligible && mergeSelection.clipIds.includes(clip.id)
        ? {
            label: `Merge ${mergeSelection.clipIds.length} selected clips`,
            icon: LayersIcon,
            action: dispatchMerge,
          }
        : {
            label:
              mergeSelection.reason ?? 'Select contiguous clips on one unlocked track to merge.',
            icon: LayersIcon,
            action: () => undefined,
            disabled: true,
          };
    const clipMissing =
      liveConfirmedMissingAssetIds !== undefined &&
      isClipMissing(clip, liveConfirmedMissingAssetIds);
    const relinkItems: ContextMenuItem[] =
      clipMissing && onRelinkMissing !== undefined
        ? [
            {
              label: 'Relink…',
              icon: WarningIcon,
              action: () => {
                if ('assetId' in clip) onRelinkMissing(clip.assetId);
              },
            },
            { label: '', action: () => undefined, dividerBefore: true },
          ]
        : [];
    const withCompound =
      clip.kind !== 'composition'
        ? [
            ...fixedWindowItems,
            { label: '', action: () => undefined, dividerBefore: true },
            mergeItem,
          ]
        : [
            ...fixedWindowItems,
            { label: '', action: () => undefined, dividerBefore: true },
            {
              label: 'Open merged timeline',
              icon: LayersIcon,
              action: () => openCompoundComposition(clip.compositionId, clip.id),
            },
            mergeItem,
          ];
    const withReveal =
      onRevealInFlow === undefined
        ? withCompound
        : [
            ...withCompound,
            { label: '', action: () => {}, dividerBefore: true },
            { label: 'Reveal in Flow', action: () => onRevealInFlow(clip.id) },
          ];

    setMenu({
      x: clientX,
      y: clientY,
      items: [...relinkItems, ...withReveal],
      trackId,
      clipId: clip.id,
    });
  };

  const handleImportClick = useCallback(() => {
    if (importingRef.current) {
      showToast?.('A media import is already running.', 'info');
      return;
    }
    if (onBeginMediaImport === undefined && onImportMedia === undefined) {
      onOpenAssetLibrary?.();
      showToast?.('Open the Assets panel to import media in this workspace.', 'info');
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = 'video/*,audio/*,image/*';
    input.onchange = (event) => {
      const files = Array.from((event.target as HTMLInputElement).files || []);
      input.onchange = null;
      // A cancelled chooser never owns a batch. Reject stale or overlapping
      // selections before creating one, including after panel unmount.
      if (files.length === 0 || !mountedRef.current || importingRef.current) return;
      importingRef.current = true;
      void (async () => {
        const imported: TimelineMediaAsset[] = [];
        const failures: string[] = [];
        let batch: TimelinePickerBatch | undefined;
        const wanted = () => mountedRef.current && (batch?.current() ?? true);
        try {
          batch = onBeginMediaImport?.(files);
          if (batch !== undefined) activePickerBatch.current = batch;
          if (!wanted()) return;
          showToast?.(
            files.length === 1
              ? 'Importing ' + files[0]!.name + '...'
              : 'Importing ' + files.length + ' files...',
            'info',
          );
          for (const [index, file] of files.entries()) {
            if (!wanted()) break;
            try {
              const asset = await (batch === undefined
                ? onImportMedia!(file)
                : batch.importFile(file, index));
              if (!wanted()) break;
              imported.push(asset);
            } catch (error) {
              failures.push(file.name + ': ' + errorMessage(error));
              if (!wanted()) break;
            }
          }
          if (!wanted()) return;
          if (imported.length > 0) {
            if (batch !== undefined) {
              // The App owns fresh destination resolution, final receipt fence,
              // and the single history transaction for this exact batch.
              batch.place(imported);
            } else {
              const lockedTrackIds = new Set(
                tracksRef.current.filter((track) => track.locked).map((track) => track.id),
              );
              const batchToken = Date.now();
              const clipIds = imported.map(
                (asset, index) =>
                  (asset.kind === 'audio' ? 'voice' : 'clip') +
                  '-' +
                  asset.id +
                  '-' +
                  batchToken +
                  '-' +
                  index,
              );
              const transaction = buildTimelineMediaImportTransaction(
                compositionRef.current,
                imported,
                playheadUs,
                lockedTrackIds,
                (_asset, index) => clipIds[index]!,
              );
              dispatchMediaPlacements(
                imported.map((asset, index) => ({ asset, clipId: clipIds[index]! })),
                transaction,
              );
            }
          }
          if (!wanted()) return;
          if (failures.length > 0) {
            showToast?.(
              imported.length + ' imported; ' + failures.length + ' failed. ' + failures[0],
              'error',
            );
          } else if (imported.length > 0) {
            showToast?.(
              imported.length === 1
                ? imported[0]!.displayName + ' backed up and added to the timeline.'
                : imported.length + ' files backed up and added to the timeline.',
              'success',
            );
          }
        } catch (error) {
          if (wanted())
            showToast?.('Failed to add imported media: ' + errorMessage(error), 'error');
        } finally {
          // Even all-file failure or a rejected placement releases the exact
          // operation. An unmounted panel cannot release a newer panel's batch.
          if (activePickerBatch.current === batch) activePickerBatch.current = null;
          batch?.finish();
          importingRef.current = false;
        }
      })();
    };
    input.click();
  }, [
    dispatchMediaPlacements,
    onBeginMediaImport,
    onImportMedia,
    onOpenAssetLibrary,
    playheadUs,
    showToast,
  ]);

  const handleRunwayFilesDrop = useCallback(
    (files: readonly File[], clientX: number, rect: DOMRect) => {
      if (files.length === 0) return;
      if (onImportFiles !== undefined) {
        onImportFiles(files, {
          surface: 'timeline',
          timeUs: timelineDropTimeAt(clientX, rect),
          newTrack: true,
        });
        return;
      }
      showToast?.('File import is unavailable in this workspace.', 'error');
    },
    [onImportFiles, showToast, timelineDropTimeAt],
  );

  const deliverFilesDrop = useCallback(
    (files: readonly File[], target: DroppedFilesTarget) => {
      if (files.length === 0) return;
      if (onImportFiles !== undefined) {
        onImportFiles(files, target);
        return;
      }
      showToast?.('File import is unavailable in this workspace.', 'error');
    },
    [onImportFiles, showToast],
  );

  const handleBlankTimelineFilesDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes('Files')) return;
      const target = event.target as HTMLElement;
      if (
        target.closest(
          '.timeline-lane, .timeline-runway, .timeline-empty-state, .timeline-file-new-track-drop',
        ) !== null
      )
        return;
      const trackRows = Array.from(
        event.currentTarget.querySelectorAll<HTMLElement>('.timeline-track'),
      );
      const lastTrackBottom = Math.max(
        0,
        ...trackRows.map((row) => row.getBoundingClientRect().bottom),
      );
      if (trackRows.length > 0 && event.clientY < lastTrackBottom) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      const axis = event.currentTarget.querySelector('.timeline-tracks-grid');
      const rect = axis?.getBoundingClientRect() ?? event.currentTarget.getBoundingClientRect();
      setFileDropIndicator({
        timeUs: timelineDropTimeAt(event.clientX, rect),
        newTrack: true,
      });
    },
    [timelineDropTimeAt],
  );

  const handleBlankTimelineFilesDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes('Files') && event.dataTransfer.files.length === 0)
        return;
      const target = event.target as HTMLElement;
      if (
        target.closest(
          '.timeline-lane, .timeline-runway, .timeline-empty-state, .timeline-file-new-track-drop',
        ) !== null
      )
        return;
      const trackRows = Array.from(
        event.currentTarget.querySelectorAll<HTMLElement>('.timeline-track'),
      );
      const lastTrackBottom = Math.max(
        0,
        ...trackRows.map((row) => row.getBoundingClientRect().bottom),
      );
      if (trackRows.length > 0 && event.clientY < lastTrackBottom) return;
      event.preventDefault();
      event.stopPropagation();
      const axis = event.currentTarget.querySelector('.timeline-tracks-grid');
      const rect = axis?.getBoundingClientRect() ?? event.currentTarget.getBoundingClientRect();
      const timeUs = timelineDropTimeAt(event.clientX, rect);
      setFileDropIndicator(undefined);
      deliverFilesDrop(Array.from(event.dataTransfer.files), {
        surface: 'timeline',
        timeUs,
        newTrack: true,
      });
    },
    [deliverFilesDrop, timelineDropTimeAt],
  );

  const handleAssetDrop = useCallback(
    (asset: {
      readonly assetId: string;
      readonly kind: string;
      readonly displayName?: string;
      readonly sha256?: string;
      readonly bytes?: number;
      readonly descriptor?: TimelineMediaAsset['descriptor'];
    }): boolean => {
      const liveComposition = compositionRef.current;
      const kind = asset.kind === 'audio' || asset.kind === 'image' ? asset.kind : 'video';
      const timelineAsset: TimelineMediaAsset = {
        id: asset.assetId,
        kind,
        displayName: asset.displayName ?? asset.assetId,
        ...(asset.sha256 === undefined ? {} : { sha256: asset.sha256 }),
        ...(asset.bytes === undefined ? {} : { bytes: asset.bytes }),
        descriptor: asset.descriptor ?? {},
      };
      const clipId = `${kind === 'audio' ? 'voice' : 'clip'}-${asset.assetId}-${Date.now()}`;
      dispatchMediaPlacementsRef.current(
        [{ asset: timelineAsset, clipId }],
        buildTimelineMediaImportTransaction(
          liveComposition,
          [timelineAsset],
          playheadUsRef.current,
          new Set(tracksRef.current.filter((track) => track.locked).map((track) => track.id)),
          () => clipId,
        ),
      );
      return true;
    },
    [],
  );
  const handleAssetDropRef = useRef(handleAssetDrop);
  handleAssetDropRef.current = handleAssetDrop;

  const handleEditorPointerDndMove = useCallback(
    (
      payload: EditorPointerDragPayload,
      target: EditorPointerDropTarget | undefined,
      event: globalThis.PointerEvent | undefined,
    ) => {
      if (event === undefined) {
        libraryDragAutoScroll.stop();
        setDragEffectOverClipId(null);
        setFileDropIndicator(undefined);
        return;
      }
      if (scrollLibraryPointerNearEdge(event.clientX, event.clientY) === undefined) {
        libraryDragAutoScroll.stop();
      } else {
        libraryDragAutoScroll.move(event.clientX, event.clientY);
      }
      setDragEffectOverClipId(
        payload.kind === 'effect' && target?.kind === 'timeline-clip'
          ? (target.clipId ?? null)
          : null,
      );
      if (
        payload.kind === 'media' &&
        (target?.kind === 'timeline-track' || target?.kind === 'timeline-clip')
      ) {
        setFileDropIndicator({
          trackId: target.trackId,
          timeUs: timelineDropTimeAt(event.clientX, pointerTimelineDropRect(target)),
          newTrack: false,
        });
      } else {
        setFileDropIndicator(undefined);
      }
    },
    [libraryDragAutoScroll, scrollLibraryPointerNearEdge, timelineDropTimeAt],
  );

  const handleEditorPointerDndDrop = useCallback(
    (
      payload: EditorPointerDragPayload,
      target: EditorPointerDropTarget,
      event: globalThis.PointerEvent,
    ) => {
      libraryDragAutoScroll.stop();
      setDragEffectOverClipId(null);
      setFileDropIndicator(undefined);

      if (payload.kind === 'media') {
        const asset = payload.asset;
        const kind: TimelineMediaAsset['kind'] =
          asset.kind === 'audio' ? 'audio' : asset.kind === 'image' ? 'image' : 'video';

        type CapturedPointerTrackIntent =
          | {
              readonly mode: 'replace';
              readonly trackId: string;
              readonly clipId: string;
              readonly occurrenceKey: string;
              readonly selectionRevision: number;
              readonly replacementKey: string;
            }
          | {
              readonly mode: 'insert-before-clip';
              readonly trackId: string;
              readonly clipId: string;
              readonly clipKind: Clip['kind'];
              readonly startUs: number;
              readonly durationUs: number;
            }
          | {
              readonly mode: 'insert-at-cut';
              readonly trackId: string;
              readonly leftClipId: string;
              readonly rightClipId: string;
              readonly leftStartUs: number;
              readonly leftDurationUs: number;
              readonly leftEndUs: number;
              readonly rightStartUs: number;
              readonly rightDurationUs: number;
            }
          | {
              readonly mode: 'insert-at-time';
              readonly trackId: string;
              readonly startUs: number;
            }
          | {
              readonly mode: 'normal';
              readonly trackId: string;
            };

        let dropUs = 0;
        let capturedTrackIntent: CapturedPointerTrackIntent | undefined;
        let authoredReplacement: VideoClip | undefined;
        if (target.kind === 'timeline-empty') {
          // Valid empty-timeline target.
        } else if (target.kind === 'timeline-runway') {
          if ((kind === 'audio' ? 'audio' : 'visual') !== target.family) {
            showToast?.('Audio and visual media must use their matching runway.', 'info');
            return;
          }
          dropUs = timelineDropTimeAt(event.clientX, target.element.getBoundingClientRect());
        } else if (
          target.kind === 'timeline-track' ||
          target.kind === 'timeline-clip' ||
          target.kind === 'timeline-cut'
        ) {
          const track = composition.tracks.find((candidate) => candidate.id === target.trackId);
          if (track === undefined || track.locked === true) return;
          const elementKind = kind === 'audio' ? 'audio' : 'video';
          if (!canPlaceTimelineElement(elementKind, track, elementKinds)) {
            showToast?.(
              `${kind === 'audio' ? 'Audio' : 'Visual'} media must be dropped on a compatible ${trackFamilyForElement(elementKind)} track.`,
              'info',
            );
            return;
          }
          dropUs = timelineDropTimeAt(event.clientX, pointerTimelineDropRect(target));
          const existingClip =
            target.kind === 'timeline-clip'
              ? track.clips.find((candidate) => candidate.id === target.clipId)
              : undefined;
          const altKey = event.altKey;
          const insertMode = !altKey && (event.ctrlKey || event.metaKey);

          if (altKey) {
            if (target.kind !== 'timeline-clip' || existingClip === undefined) {
              showToast?.('Drop onto a clip while holding Alt to replace it.', 'info');
              return;
            }
            if (existingClip.kind === 'video' && existingClip.speedCurve !== undefined) {
              if (!folderProjectBound || !onReplaceAuthoredCurveSource || instancePath.length > 0) {
                showToast?.(
                  'Speed curve replacement requires verified saved folder originals.',
                  'info',
                );
                return;
              }
              authoredReplacement = existingClip;
            }
            const occurrenceKey = liveTrimKey.current(existingClip.id);
            if (occurrenceKey === undefined) {
              showToast?.('This clip cannot be replaced in its current state.', 'info');
              return;
            }
            capturedTrackIntent = {
              mode: 'replace',
              trackId: track.id,
              clipId: existingClip.id,
              occurrenceKey,
              selectionRevision: replacementOwner.current.selectionRevision,
              replacementKey: mediaCacheScope.assetKey(asset.assetId),
            };
          } else if (insertMode) {
            let insertStartUs = dropUs;
            if (target.kind === 'timeline-clip') {
              if (existingClip === undefined) return;
              insertStartUs = existingClip.startUs;
              capturedTrackIntent = {
                mode: 'insert-before-clip',
                trackId: track.id,
                clipId: existingClip.id,
                clipKind: existingClip.kind,
                startUs: existingClip.startUs,
                durationUs: existingClip.durationUs,
              };
            } else if (target.kind === 'timeline-cut') {
              const leftClip = track.clips.find((candidate) => candidate.id === target.leftClipId);
              const rightClip = track.clips.find(
                (candidate) => candidate.id === target.rightClipId,
              );
              if (leftClip === undefined || rightClip === undefined) return;
              insertStartUs = rightClip.startUs;
              capturedTrackIntent = {
                mode: 'insert-at-cut',
                trackId: track.id,
                leftClipId: leftClip.id,
                rightClipId: rightClip.id,
                leftStartUs: leftClip.startUs,
                leftDurationUs: leftClip.durationUs,
                leftEndUs: leftClip.startUs + leftClip.durationUs,
                rightStartUs: rightClip.startUs,
                rightDurationUs: rightClip.durationUs,
              };
            } else {
              capturedTrackIntent = {
                mode: 'insert-at-time',
                trackId: track.id,
                startUs: dropUs,
              };
            }
            const precheck = buildTimelineClipInsertTransaction({
              composition,
              trackId: track.id,
              asset: {
                assetId: asset.assetId,
                displayName: asset.displayName ?? asset.assetId,
                durationUs: safeAssetDuration(asset),
              },
              clipId: 'precheck',
              startUs: insertStartUs,
            });
            if (precheck === undefined) {
              showToast?.('Drop in a clear timeline position to insert media.', 'info');
              return;
            }
          } else {
            capturedTrackIntent = {
              mode: 'normal',
              trackId: track.id,
            };
          }
        } else {
          return;
        }

        if (
          authoredReplacement === undefined &&
          LIBRARY_CATALOG_ASSET_ID_PATTERN.test(asset.assetId) &&
          ((folderProjectBound &&
            (payload.librarySource === undefined ||
              onResolveLibraryAssetForPlacement === undefined)) ||
            (isDesktopHost() &&
              onResolveLibraryAssetForPlacement !== undefined &&
              payload.librarySource === undefined))
        ) {
          showToast?.(
            'Unable to verify the asset library item. Refresh the Assets panel and try again.',
            'error',
          );
          return;
        }

        const compositionIdAtDrop = composition.id;
        const instancePathKeyAtDrop = JSON.stringify(instancePath);
        const reportDropError = (error: unknown) => {
          if (!mountedRef.current) return;
          showToastRef.current?.(
            `Failed to add media to the timeline: ${
              error instanceof Error ? error.message : String(error)
            }`,
            'error',
          );
        };

        const currentReplacementClip = () => {
          if (capturedTrackIntent?.mode !== 'replace') return;
          const intent = capturedTrackIntent;
          const live = compositionRef.current;
          const track = live.tracks.find((candidate) => candidate.id === intent.trackId);
          const clip = track?.clips.find((candidate) => candidate.id === intent.clipId);
          const owner = replacementOwner.current;
          if (
            !mountedRef.current ||
            live.id !== compositionIdAtDrop ||
            JSON.stringify(instancePathRef.current) !== instancePathKeyAtDrop ||
            track?.locked === true ||
            clip === undefined ||
            owner.selectionRevision !== intent.selectionRevision ||
            owner.mediaCacheScope !== mediaCacheScope ||
            liveTrimKey.current(clip.id) !== intent.occurrenceKey ||
            owner.mediaCacheScope.assetKey(asset.assetId) !== intent.replacementKey
          )
            return;
          return clip;
        };

        if (authoredReplacement !== undefined && capturedTrackIntent?.mode === 'replace') {
          const before = authoredReplacement;
          const replacementId = resolveSavedCurveReplacementId(
            visualProjectRef.current?.assets ?? {},
            asset,
          );
          if (replacementId === undefined) {
            reportDropError(new Error('Choose a video with one matching saved project original.'));
            return;
          }
          const signal = AbortSignal.any([
            surfaceAbortRef.current.signal,
            mediaCacheScope.assetSignal(asset.assetId),
            mediaCacheScope.assetSignal(before.assetId),
            mediaCacheScope.assetSignal(replacementId),
          ]);
          void onReplaceAuthoredCurveSource?.(
            capturedTrackIntent.trackId,
            before,
            replacementId,
            signal,
            () => !signal.aborted && currentReplacementClip() === before,
          ).catch(reportDropError);
          return;
        }

        const applyMediaDrop = (
          rawResolvedAsset: EditorPointerMediaAsset,
          fence?: LibraryPlacementFence,
        ): boolean => {
          const liveComposition = compositionRef.current;
          if (
            !mountedRef.current ||
            liveComposition.id !== compositionIdAtDrop ||
            JSON.stringify(instancePathRef.current) !== instancePathKeyAtDrop ||
            (fence !== undefined && !fence.isCurrent())
          ) {
            return false;
          }
          const resolvedAsset = resolveAuthoritativeDropAsset(rawResolvedAsset);
          const resolvedKind: TimelineMediaAsset['kind'] =
            resolvedAsset.kind === 'audio'
              ? 'audio'
              : resolvedAsset.kind === 'image'
                ? 'image'
                : 'video';
          const timelineAsset: TimelineMediaAsset = {
            id: resolvedAsset.assetId,
            kind: resolvedKind,
            displayName: resolvedAsset.displayName ?? resolvedAsset.assetId,
            ...(resolvedAsset.sha256 === undefined ? {} : { sha256: resolvedAsset.sha256 }),
            ...(resolvedAsset.bytes === undefined ? {} : { bytes: resolvedAsset.bytes }),
            descriptor: resolvedAsset.descriptor ?? {},
          };

          if (target.kind === 'timeline-empty') {
            return handleAssetDropRef.current(resolvedAsset);
          }
          if (target.kind === 'timeline-runway') {
            return createTrackFromAssetDropRef.current(resolvedAsset, dropUs);
          }
          if (capturedTrackIntent === undefined) return false;

          const liveTrack = liveComposition.tracks.find(
            (candidate) => candidate.id === capturedTrackIntent.trackId,
          );
          if (liveTrack === undefined || liveTrack.locked === true) return false;
          const liveElementKind = resolvedKind === 'audio' ? 'audio' : 'video';
          if (!canPlaceTimelineElement(liveElementKind, liveTrack, elementKindsRef.current))
            return false;

          if (capturedTrackIntent.mode === 'replace') {
            const liveClip = currentReplacementClip();
            if (liveClip === undefined) {
              showToastRef.current?.(
                'The target clip changed before media replacement could finish.',
                'info',
              );
              return false;
            }
            const transaction = buildTimelineClipReplaceTransaction({
              composition: liveComposition,
              trackId: liveTrack.id,
              clip: liveClip,
              assetId: resolvedAsset.assetId,
              displayName: timelineAsset.displayName,
            });
            if (transaction === undefined) return false;
            try {
              dispatchMediaPlacementsRef.current(
                [{ asset: timelineAsset, clipId: liveClip.id }],
                transaction,
              );
            } catch (error) {
              if (
                !(error instanceof CommandError) ||
                error.code !== 'COMMAND_VALIDATION_SOURCE_BOUNDARY'
              )
                throw error;
              showToastRef.current?.(
                'The replacement cannot cover this clip’s source range. The original clip is unchanged.',
                'error',
              );
              return false;
            }
            return true;
          }

          if (
            capturedTrackIntent.mode === 'insert-before-clip' ||
            capturedTrackIntent.mode === 'insert-at-cut' ||
            capturedTrackIntent.mode === 'insert-at-time'
          ) {
            let insertStartUs: number;
            if (capturedTrackIntent.mode === 'insert-before-clip') {
              const liveClip = liveTrack.clips.find(
                (candidate) => candidate.id === capturedTrackIntent.clipId,
              );
              if (
                liveClip === undefined ||
                liveClip.kind !== capturedTrackIntent.clipKind ||
                liveClip.startUs !== capturedTrackIntent.startUs ||
                liveClip.durationUs !== capturedTrackIntent.durationUs
              ) {
                showToastRef.current?.(
                  'The target clip changed before media insertion could finish.',
                  'info',
                );
                return false;
              }
              insertStartUs = liveClip.startUs;
            } else if (capturedTrackIntent.mode === 'insert-at-cut') {
              const intent = capturedTrackIntent;
              const liveLeft = liveTrack.clips.find(
                (candidate) => candidate.id === intent.leftClipId,
              );
              const liveRight = liveTrack.clips.find(
                (candidate) => candidate.id === intent.rightClipId,
              );
              const cutOccupied = liveTrack.clips.some(
                (candidate) =>
                  candidate.id !== intent.leftClipId &&
                  candidate.id !== intent.rightClipId &&
                  candidate.startUs + candidate.durationUs > intent.leftEndUs &&
                  candidate.startUs < intent.rightStartUs,
              );
              if (
                liveLeft === undefined ||
                liveRight === undefined ||
                cutOccupied ||
                liveLeft.startUs !== intent.leftStartUs ||
                liveLeft.durationUs !== intent.leftDurationUs ||
                liveLeft.startUs + liveLeft.durationUs !== intent.leftEndUs ||
                liveRight.startUs !== intent.rightStartUs ||
                liveRight.durationUs !== intent.rightDurationUs
              ) {
                showToastRef.current?.(
                  'The target cut changed before media insertion could finish.',
                  'info',
                );
                return false;
              }
              insertStartUs = liveRight.startUs;
            } else {
              insertStartUs = capturedTrackIntent.startUs;
            }

            const clipId = `${resolvedKind === 'audio' ? 'voice' : 'clip'}-${resolvedAsset.assetId}-${Date.now()}`;
            const transaction = buildTimelineClipInsertTransaction({
              composition: liveComposition,
              trackId: liveTrack.id,
              asset: {
                assetId: resolvedAsset.assetId,
                displayName: timelineAsset.displayName,
                durationUs: safeAssetDuration(resolvedAsset),
              },
              clipId,
              startUs: insertStartUs,
            });
            if (transaction === undefined) {
              showToastRef.current?.('Drop in a clear timeline position to insert media.', 'info');
              return false;
            }
            dispatchMediaPlacementsRef.current([{ asset: timelineAsset, clipId }], transaction);
            return true;
          }

          return insertAssetOnTrackRef.current(liveTrack.id, resolvedAsset, dropUs);
        };

        if (
          payload.librarySource !== undefined &&
          onResolveLibraryAssetForPlacement !== undefined
        ) {
          let committedInQueue = false;
          const commitPointerLibraryDrop = async (
            resolution: Extract<LibraryPlacementResolution, { kind: 'resolved' | 'passthrough' }>,
          ) => {
            committedInQueue = true;
            // Folder imports can resolve a catalog ID to a different project
            // asset. Guard that generation too while its attachment is prepared.
            const resolvedId =
              resolution.kind === 'resolved'
                ? resolution.asset.id
                : (resolution.verifiedAsset?.id ?? asset.assetId);
            const generation =
              capturedTrackIntent?.mode === 'replace'
                ? mediaCacheScope.assetSignal(resolvedId)
                : undefined;
            const isCancelled = () =>
              !mountedRef.current ||
              generation?.aborted === true ||
              surfaceAbortRef.current.signal.aborted ||
              resolution.fence?.signal?.aborted === true;
            if (
              isCancelled() ||
              (resolution.fence !== undefined && !resolution.fence.isCurrent())
            ) {
              if (resolution.kind === 'resolved') {
                await resolution.rollbackAttachment?.();
              }
              return;
            }
            if (capturedTrackIntent?.mode === 'replace' && currentReplacementClip() === undefined) {
              showToastRef.current?.(
                'The target clip changed before media replacement could finish.',
                'info',
              );
              if (resolution.kind === 'resolved') await resolution.rollbackAttachment?.();
              return;
            }
            if (resolution.kind === 'passthrough') {
              if (folderProjectBound && LIBRARY_CATALOG_ASSET_ID_PATTERN.test(asset.assetId)) {
                showToastRef.current?.(
                  'Unable to verify the asset library item. Refresh the Assets panel and try again.',
                  'error',
                );
                return;
              }
              const passthroughCandidate =
                resolution.verifiedAsset === undefined
                  ? asset
                  : {
                      assetId: resolution.verifiedAsset.id,
                      kind: resolution.verifiedAsset.kind,
                      displayName: resolution.verifiedAsset.displayName,
                      sha256: resolution.verifiedAsset.sha256,
                      bytes: resolution.verifiedAsset.bytes,
                      descriptor: resolution.verifiedAsset.descriptor,
                    };
              try {
                await resolution.prepareAttachment?.();
                if (
                  isCancelled() ||
                  (resolution.fence !== undefined && !resolution.fence.isCurrent())
                ) {
                  return;
                }
                applyMediaDrop(passthroughCandidate, resolution.fence);
              } catch (error) {
                if (isCancelled()) return;
                reportDropError(error);
              }
              return;
            }
            try {
              await resolution.prepareAttachment?.();
              if (
                isCancelled() ||
                (resolution.fence !== undefined && !resolution.fence.isCurrent())
              ) {
                await resolution.rollbackAttachment?.();
                return;
              }
              const placed = applyMediaDrop(
                {
                  assetId: resolution.asset.id,
                  kind: resolution.asset.kind,
                  displayName: resolution.asset.displayName,
                  sha256: resolution.asset.sha256,
                  bytes: resolution.asset.bytes,
                  descriptor: resolution.asset.descriptor,
                },
                resolution.fence,
              );
              if (placed) resolution.markAttached?.();
              else await resolution.rollbackAttachment?.();
            } catch (error) {
              await resolution.rollbackAttachment?.();
              if (isCancelled()) return;
              reportDropError(error);
            }
          };
          Promise.resolve(
            onResolveLibraryAssetForPlacement(
              payload.librarySource,
              {
                isCurrent: () => mountedRef.current,
                signal: surfaceAbortRef.current.signal,
              },
              commitPointerLibraryDrop,
            ),
          )
            .then(async (resolution) => {
              if (resolution.kind === 'aborted') return;
              if (!committedInQueue) {
                await commitPointerLibraryDrop(resolution);
              }
            })
            .catch(reportDropError);
          return;
        }

        try {
          applyMediaDrop(asset);
        } catch (error) {
          reportDropError(error);
        }
        return;
      }

      if (payload.kind === 'effect' && target.kind === 'timeline-clip') {
        const track = composition.tracks.find((candidate) => candidate.id === target.trackId);
        if (track === undefined || track.locked === true) return;
        if (track.clips.some((clip) => clip.id === target.clipId)) {
          onEffectDrop?.(payload.effectId, target.clipId, target.trackId);
        }
        return;
      }

      if (payload.kind === 'transition' && target.kind === 'timeline-cut') {
        const track = composition.tracks.find((candidate) => candidate.id === target.trackId);
        if (track === undefined || track.locked === true) return;
        onTransitionDrop?.(
          payload.transitionId,
          target.leftClipId,
          target.rightClipId,
          target.trackId,
        );
      }
    },
    [
      composition,
      elementKinds,
      folderProjectBound,
      instancePath,
      onEffectDrop,
      mediaCacheScope,
      onResolveLibraryAssetForPlacement,
      onReplaceAuthoredCurveSource,
      onTransitionDrop,
      libraryDragAutoScroll,
      resolveAuthoritativeDropAsset,
      showToast,
      timelineDropTimeAt,
    ],
  );

  useEffect(() => {
    const root = pointerDndRootRef.current;
    if (root === null) return;
    return registerEditorPointerDndRoot(root, {
      onMove: handleEditorPointerDndMove,
      onDrop: handleEditorPointerDndDrop,
      onEnd: libraryDragAutoScroll.stop,
    });
  }, [handleEditorPointerDndDrop, handleEditorPointerDndMove, libraryDragAutoScroll]);

  const handleAddFromLibrary = useCallback(() => {
    if (onOpenAssetLibrary !== undefined) {
      onOpenAssetLibrary();
      return;
    }
    showToast?.('The Assets panel is unavailable in this workspace.', 'info');
  }, [onOpenAssetLibrary, showToast]);

  // The tool keys of the Timeline (scope: the pointer is over the timeline or focus is inside it). They call the
  // same handlers as the toolbar and the clip menu, through a ref that is refreshed on every render.
  const toolKeyActions = useRef<Record<TimelineToolKeyAction, () => void>>(
    {} as Record<TimelineToolKeyAction, () => void>,
  );
  const rateStretchActiveRef = useRef(false);
  rateStretchActiveRef.current = editTool === 'rate-stretch';
  toolKeyActions.current = {
    'tool.select': () => {
      setEditTool(undefined);
      setSelectToolActive(true);
      setSplitToolActive(false);
    },
    'tool.split': () => {
      setEditTool(undefined);
      setSplitToolActive((active) => {
        setSelectToolActive(active);
        return !active;
      });
    },
    'tool.rateStretch': () => {
      const next = editTool === 'rate-stretch' ? undefined : 'rate-stretch';
      setEditTool(next);
      setSelectToolActive(next === undefined);
      setSplitToolActive(false);
    },
    'marker.add': () => onAddMarker?.(playheadUs, nextTimelineMarkerLabel(markers)),
    'track.addVisual': () => addTrack('visual'),
    'track.addAudio': () => addTrack('audio'),
    'zoom.in': () =>
      applyZoom(
        stepZoomPixelsPerSecond(
          viewport.pixelsPerSecond,
          'in',
          zoomBounds.minPps,
          zoomBounds.maxPps,
        ),
      ),
    'zoom.out': () =>
      applyZoom(
        stepZoomPixelsPerSecond(
          viewport.pixelsPerSecond,
          'out',
          zoomBounds.minPps,
          zoomBounds.maxPps,
        ),
      ),
    'zoom.fit': fitToWidth,
    'clip.freeze': () => {
      const picked = selectedClipEntry();
      if (picked !== undefined) dispatchFreeze(picked.track.id, picked.clip.id);
    },
    'clip.reverse': () => {
      const picked = selectedClipEntry();
      if (picked !== undefined) dispatchReverse(picked.track.id, picked.clip.id);
    },
    'clip.rippleDelete': () => {
      const picked = selectedClipEntry();
      if (picked !== undefined) dispatchDelete(picked.track.id, picked.clip.id);
    },
    'media.import': handleImportClick,
  };
  function selectedClipEntry() {
    for (const track of composition?.tracks ?? []) {
      const clip = track.clips.find((candidate) => selectedIds.includes(candidate.id));
      if (clip !== undefined) return { track, clip };
    }
    return undefined;
  }
  useEffect(() => {
    const root = pointerDndRootRef.current;
    let pointerOver = false;
    const enter = () => {
      pointerOver = true;
    };
    const leave = () => {
      pointerOver = false;
    };
    root?.addEventListener('pointerenter', enter);
    root?.addEventListener('pointerleave', leave);
    const removeScope = scopedKeyTable.setScope(TIMELINE_KEY_SCOPE, () => {
      const focused = document.activeElement;
      // The clip menu is drawn on the page body (outside the panel), so an open menu counts as being in the timeline.
      return (
        pointerOver ||
        (root !== null && focused !== null && root.contains(focused)) ||
        document.querySelector('.timeline-context-menu') !== null
      );
    });
    const removeKeys = scopedKeyTable.register({
      scope: TIMELINE_KEY_SCOPE,
      match: (event) =>
        timelineToolKey(event) !== undefined ||
        (rateStretchActiveRef.current &&
          event.key === 'Escape' &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          !event.shiftKey),
      run: (event) => {
        const action = timelineToolKey(event);
        if (action === 'tool.rateStretch' && event.repeat) return;
        if (action !== undefined) toolKeyActions.current[action]();
        else if (event.key === 'Escape') toolKeyActions.current['tool.select']();
      },
    });
    return () => {
      root?.removeEventListener('pointerenter', enter);
      root?.removeEventListener('pointerleave', leave);
      removeScope();
      removeKeys();
    };
  }, [pointerDndRootRef]);

  const clipDispatcherImplRef = useRef<TimelineClipDispatcher>(null!);
  clipDispatcherImplRef.current = {
    readTrimKey: (id) => liveTrimKey.current(id),
    getSnapAnchors: getLiveSnapAnchors,
    resolveTrim: (trackId, targetClip, edge, timeUs) =>
      resolveTrackTrim(trackId)(targetClip, edge, timeUs),
    resolveCompoundTrim: (trackId, mode, targetClip, edge, requestedUs) =>
      resolveCompoundPreviewEdge({
        mode,
        project,
        compositionId: composition.id,
        trackId,
        clip: targetClip,
        edge,
        requestedUs,
        snapping,
        assets: visualProject?.assets,
        visual: visualProject,
        offlineAssets: missingAssetIds,
      }),
    onEditGesture: (trackId, clipId, request) =>
      tracks.find((item) => item.id === trackId)?.locked === true
        ? false
        : editClip(trackId)(clipId, request),
    onSelect: selectClip,
    onMove: (trackId, clipId, newStartUs, targetTrackId) =>
      tracks.find((item) => item.id === trackId)?.locked === true
        ? false
        : moveClip(trackId)(clipId, newStartUs, targetTrackId),
    onTrim: (trackId, clipId, edge, timeUs) =>
      tracks.find((item) => item.id === trackId)?.locked === true
        ? false
        : trimClip(trackId)(clipId, edge, timeUs),
    onFrameTrim: (trackId, clipId, edge) =>
      tracks.find((item) => item.id === trackId)?.locked === true
        ? false
        : trimClipFrame(trackId)(clipId, edge),
    onContextMenu: (trackId, clipId, x, y) => {
      const source = composition.tracks.find((item) => item.id === trackId);
      const target = source?.clips.find((c) => c.id === clipId);
      if (target === undefined) return;
      openClipMenu(trackId, target, x, y);
    },
    onOpenComposition: openCompoundComposition,
    onSplitHover: (atUs) => {
      if (splitToolActive) setSplitGuideUs(atUs);
    },
    onSplitAt: (trackId, clipId, atUs) => {
      if (splitToolActive) dispatchSplitAt(trackId, clipId, atUs);
    },
    snapClipStartUs,
    onDragMove: scrollTimelineNearPointer,
    onMovePreview: (trackId, clipId, startUs, targetId) =>
      previewMove(trackId, clipId, startUs, targetId),
    onRestoreSelection: () => {
      if (onSelectClips !== undefined) {
        onSelectClips(selectedIds);
      } else {
        onClearSelection();
        for (const selectedId of selectedIds) onToggleSelection(selectedId);
      }
    },
    onRelinkMissingAsset: (assetId) => onRelinkMissing?.(assetId),
    onClipAudioOverlayCommit: (edit) => {
      if (panelContext?.setAudioState === undefined) return;
      const currentAudio = panelContext.audioState ?? audioStateFromProject(visualProject ?? {});
      const prev = currentAudio.clips[edit.clipId] ?? {
        gain: 1,
        pan: 0,
        mute: false,
        solo: false,
      };
      const nextClip =
        edit.kind === 'gain'
          ? {
              ...prev,
              gain: edit.value <= -60 ? 0 : Math.pow(10, edit.value / 20),
            }
          : edit.kind === 'fadeIn'
            ? {
                ...prev,
                fadeInUs: Math.max(0, Math.round(edit.value)),
              }
            : {
                ...prev,
                fadeOutUs: Math.max(0, Math.round(edit.value)),
              };
      panelContext.setAudioState({
        ...currentAudio,
        clips: {
          ...currentAudio.clips,
          [edit.clipId]: nextClip,
        },
      });
    },
    readRateStretchKey: (trackId, clipId) => rateStretchFor(trackId, clipId)?.readKey(),
    resolveRateStretch: (trackId, clipId, edge, timeUs) =>
      rateStretchFor(trackId, clipId)?.resolve(edge, timeUs),
    applyRateStretch: (trackId, clipId, result) => rateStretchFor(trackId, clipId)?.apply(result),
  };
  const clipDispatcher = useMemo<TimelineClipDispatcher>(
    () => ({
      readTrimKey: (id) => clipDispatcherImplRef.current.readTrimKey(id),
      getSnapAnchors: () => clipDispatcherImplRef.current.getSnapAnchors(),
      resolveTrim: (trackId, targetClip, edge, timeUs) =>
        clipDispatcherImplRef.current.resolveTrim(trackId, targetClip, edge, timeUs),
      resolveCompoundTrim: (trackId, mode, targetClip, edge, requestedUs) =>
        clipDispatcherImplRef.current.resolveCompoundTrim(
          trackId,
          mode,
          targetClip,
          edge,
          requestedUs,
        ),
      onEditGesture: (trackId, clipId, request) =>
        clipDispatcherImplRef.current.onEditGesture(trackId, clipId, request),
      onSelect: (id, additive) => clipDispatcherImplRef.current.onSelect(id, additive),
      onMove: (trackId, clipId, newStartUs, targetTrackId) =>
        clipDispatcherImplRef.current.onMove(trackId, clipId, newStartUs, targetTrackId),
      onTrim: (trackId, clipId, edge, timeUs) =>
        clipDispatcherImplRef.current.onTrim(trackId, clipId, edge, timeUs),
      onFrameTrim: (trackId, clipId, edge) =>
        clipDispatcherImplRef.current.onFrameTrim(trackId, clipId, edge),
      onContextMenu: (trackId, clipId, x, y) =>
        clipDispatcherImplRef.current.onContextMenu(trackId, clipId, x, y),
      onOpenComposition: (compositionId, clipId) =>
        clipDispatcherImplRef.current.onOpenComposition(compositionId, clipId),
      onSplitHover: (atUs) => clipDispatcherImplRef.current.onSplitHover(atUs),
      onSplitAt: (trackId, clipId, atUs) =>
        clipDispatcherImplRef.current.onSplitAt(trackId, clipId, atUs),
      snapClipStartUs: (clipId, rawStartUs) =>
        clipDispatcherImplRef.current.snapClipStartUs(clipId, rawStartUs),
      onDragMove: (clientX, clientY) => clipDispatcherImplRef.current.onDragMove(clientX, clientY),
      onMovePreview: (trackId, clipId, startUs, targetId) =>
        clipDispatcherImplRef.current.onMovePreview(trackId, clipId, startUs, targetId),
      onRestoreSelection: () => clipDispatcherImplRef.current.onRestoreSelection(),
      onRelinkMissingAsset: (assetId) =>
        clipDispatcherImplRef.current.onRelinkMissingAsset(assetId),
      onClipAudioOverlayCommit: (edit) =>
        clipDispatcherImplRef.current.onClipAudioOverlayCommit(edit),
      readRateStretchKey: (trackId, clipId) =>
        clipDispatcherImplRef.current.readRateStretchKey(trackId, clipId),
      resolveRateStretch: (trackId, clipId, edge, timeUs) =>
        clipDispatcherImplRef.current.resolveRateStretch(trackId, clipId, edge, timeUs),
      applyRateStretch: (trackId, clipId, result) =>
        clipDispatcherImplRef.current.applyRateStretch(trackId, clipId, result),
    }),
    [],
  );

  return (
    <article
      ref={pointerDndRootRef}
      data-editor-pointer-dnd-root=""
      tabIndex={-1}
      onPointerDownCapture={(event) => {
        // A press on the empty timeline (lane, gaps) does not focus anything, so a toolbar button used a moment ago
        // kept the focus and Space then pressed that button ("Back one second") instead of playing. Release such a
        // button's focus when the press lands outside every control, so Space reaches the editor.
        const target = event.target as HTMLElement;
        if (
          target.closest(
            'button, a, input, textarea, select, [role="menu"], [role="menuitem"], [role="slider"], [contenteditable="true"], .timeline-clip',
          ) !== null
        )
          return;
        const active = document.activeElement;
        if (active instanceof HTMLElement && active.closest('button, a, select') !== null)
          active.blur();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Delete' && event.key !== 'Backspace') return;
        // Shift+Delete is the ripple delete: the timeline's scoped keys own it.
        if (event.shiftKey) return;
        const target = event.target as HTMLElement;
        if (
          target.closest('input, textarea, select, [contenteditable="true"], [role="menu"]') !==
          null
        )
          return;
        if (selectedIds.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        dispatchDeleteSelection();
      }}
      className={
        splitToolActive
          ? 'timeline-panel split-tool-active'
          : selectToolActive
            ? 'timeline-panel select-tool-active'
            : 'timeline-panel'
      }
      data-track-density={timelineTrackDensity}
      style={{ '--timeline-track-gutter-width': `${trackGutterWidthPx}px` } as CSSProperties}
    >
      <div className="timeline-toolbar">
        {isCompoundView && onActiveCompositionChange === undefined && (
          <>
            <div className="timeline-toolbar-group timeline-toolbar-compound">
              <button
                type="button"
                className="icon-button"
                aria-label="Back to parent timeline"
                title="Back to parent timeline"
                onClick={closeCompoundComposition}
              >
                <ChevronLeftIcon />
              </button>
              <span className="timeline-compound-name">{composition.name}</span>
            </div>
            <span className="timeline-toolbar-sep" aria-hidden="true" />
          </>
        )}
        <div className="timeline-toolbar-group timeline-toolbar-primary">
          <div className="timeline-toolbar-drawer-wrap" ref={addTrackDrawerRef}>
            <button
              type="button"
              className="icon-button"
              aria-label="Add track"
              aria-haspopup="menu"
              aria-expanded={addTrackDrawerOpen}
              title="Add track"
              onClick={handleToggleAddTrackDrawer}
            >
              <PlusIcon />
            </button>
            {addTrackDrawerOpen && (
              <div className="timeline-toolbar-drawer" role="menu" aria-label="Add empty track">
                <button
                  type="button"
                  role="menuitem"
                  className="timeline-toolbar-drawer-item"
                  onClick={() => {
                    addTrack('visual');
                    setAddTrackDrawerOpen(false);
                  }}
                >
                  <VideoIcon />
                  <span className="timeline-toolbar-drawer-label">Add video track</span>
                  <span className="timeline-toolbar-drawer-shortcut">T</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="timeline-toolbar-drawer-item"
                  onClick={() => {
                    addTrack('audio');
                    setAddTrackDrawerOpen(false);
                  }}
                >
                  <AudioIcon />
                  <span className="timeline-toolbar-drawer-label">Add audio track</span>
                  <span className="timeline-toolbar-drawer-shortcut">A</span>
                </button>
              </div>
            )}
          </div>
          <span className="timeline-toolbar-sep" aria-hidden="true" />
          <div className="timeline-toolbar-drawer-wrap" ref={cursorDrawerRef}>
            <button
              type="button"
              className="icon-button timeline-toolbar-drawer-trigger"
              aria-label={splitToolActive ? 'Split tool' : 'Select tool'}
              aria-haspopup="menu"
              aria-expanded={cursorDrawerOpen}
              aria-pressed={selectToolActive || splitToolActive}
              title={
                splitToolActive
                  ? 'Cursor mode: Split (B) — click to switch'
                  : 'Cursor mode: Select (V) — click to switch'
              }
              onClick={handleToggleCursorDrawer}
            >
              {splitToolActive ? <ScissorsIcon /> : <SelectIcon />}
              <span className="timeline-toolbar-drawer-caret" aria-hidden="true">
                {cursorDrawerOpen ? <ChevronUpIcon /> : <ChevronDownIcon />}
              </span>
            </button>
            {cursorDrawerOpen && (
              <div className="timeline-toolbar-drawer" role="menu" aria-label="Cursor mode">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={selectToolActive}
                  className={`timeline-toolbar-drawer-item${selectToolActive ? ' is-active' : ''}`}
                  onClick={() => {
                    setEditTool(undefined);
                    setSplitToolActive(false);
                    setSelectToolActive(true);
                    setCursorDrawerOpen(false);
                  }}
                >
                  <SelectIcon />
                  <span className="timeline-toolbar-drawer-label">Select</span>
                  <span className="timeline-toolbar-drawer-shortcut">V</span>
                </button>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={splitToolActive}
                  className={`timeline-toolbar-drawer-item${splitToolActive ? ' is-active' : ''}`}
                  onClick={() => {
                    setEditTool(undefined);
                    setSelectToolActive(false);
                    setSplitToolActive(true);
                    setCursorDrawerOpen(false);
                  }}
                >
                  <ScissorsIcon />
                  <span className="timeline-toolbar-drawer-label">Split</span>
                  <span className="timeline-toolbar-drawer-shortcut">B</span>
                </button>
              </div>
            )}
          </div>
        </div>

        <span className="timeline-toolbar-sep" aria-hidden="true" />

        <div className="timeline-toolbar-group timeline-toolbar-secondary timeline-toolbar-edit">
          {onAddMarker !== undefined && (
            <button
              type="button"
              className="icon-button"
              aria-label="Add marker at playhead"
              title="Add marker at playhead (M)"
              onClick={() => onAddMarker(playheadUs, nextTimelineMarkerLabel(markers))}
            >
              <MarkerIcon />
            </button>
          )}
        </div>
        {onBeginMediaImport !== undefined &&
          typeof window !== 'undefined' &&
          window.location.href === 'joy-media-app://renderer/index.html' &&
          window.joyDesktop?.beginVoiceoverMicrophoneAccess !== undefined &&
          window.joyDesktop.endVoiceoverMicrophoneAccess !== undefined && (
            <div className="timeline-toolbar-group">
              <VoiceoverRecorder
                key={JSON.stringify([project.id, activeCompositionId, instancePath])}
                beginImport={onBeginMediaImport}
              />
            </div>
          )}

        <span className="timeline-toolbar-sep" aria-hidden="true" />

        <div className="timeline-toolbar-group timeline-toolbar-tools">
          <button
            type="button"
            className="icon-button"
            aria-label="Ripple edit tool"
            title="Ripple edit tool: drag a clip edge and later clips follow (Shift-drag an edge with any tool)"
            aria-pressed={editTool === 'ripple'}
            onClick={() => toggleEditTool('ripple')}
          >
            <RippleToolIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Slip edit tool"
            title="Slip edit tool: drag a clip to change its source in/out (Alt-drag a clip with any tool)"
            aria-pressed={editTool === 'slip'}
            onClick={() => toggleEditTool('slip')}
          >
            <SlipToolIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Rate Stretch tool"
            title="Rate Stretch tool (R)"
            aria-pressed={editTool === 'rate-stretch'}
            onClick={() => toggleEditTool('rate-stretch')}
          >
            <RateStretchToolIcon />
          </button>
        </div>

        <span className="timeline-toolbar-sep" aria-hidden="true" />

        <div className="timeline-toolbar-group timeline-toolbar-secondary timeline-toolbar-edit">
          <button
            className="icon-button"
            disabled={!canPaste}
            aria-label="Paste clip"
            title="Paste (Ctrl+V)"
            onClick={handlePaste}
          >
            <PasteIcon />
          </button>
          <button
            className="icon-button"
            disabled={!canDelete && selectedMarkerId === undefined}
            aria-label={selectedMarkerId !== undefined ? 'Remove marker' : 'Ripple delete'}
            title={selectedMarkerId !== undefined ? 'Remove marker (Del)' : 'Ripple delete (Del)'}
            onClick={() => {
              if (selectedMarkerId !== undefined) {
                removeMarker(selectedMarkerId);
                return;
              }
              if (selected === undefined) return;
              dispatchDelete(selected.track.id, selected.clip.id);
            }}
          >
            <TrashIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Split at playhead"
            title="Split at playhead (S)"
            disabled={!canSplitAtPlayhead}
            onClick={() => {
              if (!canSplitAtPlayhead || selected === undefined) return;
              dispatchSplitAt(selected.track.id, selected.clip.id, playheadUs);
            }}
          >
            <ScissorsIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Subject masking"
            title="Subject masking"
            disabled={selected === undefined || selected.clip.kind !== 'video'}
            onClick={() => {
              if (onOpenSubjectMasking !== undefined) {
                onOpenSubjectMasking();
              } else {
                panelContext?.openSubjectMasking?.();
              }
            }}
          >
            <SubjectMaskIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Crop"
            aria-pressed={monitorCropState.cropMode}
            disabled={!monitorCropState.cropAvailable && !monitorCropState.cropMode}
            title={
              monitorCropState.cropMode ? 'Leave crop mode (Esc)' : 'Crop the selected picture'
            }
            onClick={() => monitorCropState.toggle?.()}
          >
            <CropIcon />
          </button>
          <span className="timeline-toolbar-sep" aria-hidden="true" />
          <button
            type="button"
            className="icon-button"
            disabled={!canUndo || onUndo === undefined}
            aria-label="Undo"
            title="Undo (Ctrl+Z)"
            onClick={() => onUndo?.()}
          >
            <UndoIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            disabled={!canRedo || onRedo === undefined}
            aria-label="Redo"
            title="Redo (Ctrl+Shift+Z)"
            onClick={() => onRedo?.()}
          >
            <RedoIcon />
          </button>
          <span className="timeline-toolbar-sep" aria-hidden="true" />
          <div className="timeline-toolbar-drawer-wrap" ref={trackDensityDrawerRef}>
            <button
              type="button"
              className="icon-button timeline-toolbar-drawer-trigger"
              aria-label="Timeline track height"
              aria-haspopup="menu"
              aria-expanded={trackDensityDrawerOpen}
              aria-pressed={timelineTrackDensity === 'small' || trackDensityDrawerOpen}
              title={
                timelineTrackDensity === 'small'
                  ? 'Track height: Small (50%, previews off)'
                  : 'Track height: Large (full previews)'
              }
              onClick={handleToggleTrackDensityDrawer}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect
                  x="2"
                  y="2.5"
                  width="12"
                  height={timelineTrackDensity === 'small' ? '3.5' : '4.5'}
                  rx="1"
                />
                <rect
                  x="2"
                  y={timelineTrackDensity === 'small' ? '8' : '9'}
                  width="12"
                  height={timelineTrackDensity === 'small' ? '3.5' : '4.5'}
                  rx="1"
                />
              </svg>
              <span className="timeline-toolbar-drawer-caret" aria-hidden="true">
                <ChevronDownIcon />
              </span>
            </button>
            {trackDensityDrawerOpen && (
              <div
                className="timeline-toolbar-drawer"
                role="menu"
                aria-label="Timeline track height options"
              >
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={timelineTrackDensity === 'large'}
                  className={`timeline-toolbar-drawer-item${timelineTrackDensity === 'large' ? ' is-active' : ''}`}
                  onClick={() => {
                    setTimelineTrackDensity('large');
                    setTrackDensityDrawerOpen(false);
                  }}
                >
                  <svg
                    width="15"
                    height="15"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <rect x="2" y="2" width="12" height="5" rx="1" />
                    <rect x="2" y="9" width="12" height="5" rx="1" />
                  </svg>
                  <span>Large</span>
                </button>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={timelineTrackDensity === 'small'}
                  className={`timeline-toolbar-drawer-item${timelineTrackDensity === 'small' ? ' is-active' : ''}`}
                  onClick={() => {
                    setTimelineTrackDensity('small');
                    setTrackDensityDrawerOpen(false);
                  }}
                >
                  <svg
                    width="15"
                    height="15"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <rect x="2" y="3" width="12" height="2.6" rx="0.8" />
                    <rect x="2" y="6.7" width="12" height="2.6" rx="0.8" />
                    <rect x="2" y="10.4" width="12" height="2.6" rx="0.8" />
                  </svg>
                  <span>Small</span>
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="timeline-toolbar-group timeline-toolbar-snap">
          <button
            type="button"
            className="icon-button"
            aria-label={snapping ? 'Snapping enabled' : 'Snapping disabled'}
            title={snapping ? 'Disable snapping (N)' : 'Enable snapping (N)'}
            aria-pressed={snapping}
            onClick={handleToggleSnapping}
          >
            <MagnetIcon />
          </button>
        </div>

        <span className="timeline-toolbar-sep" aria-hidden="true" />

        <div className="timeline-toolbar-group timeline-toolbar-zoom timeline-toolbar-view">
          <button
            type="button"
            className="icon-button"
            aria-label="Zoom out"
            title="Zoom out (-)"
            onClick={() =>
              applyZoom(
                stepZoomPixelsPerSecond(
                  viewport.pixelsPerSecond,
                  'out',
                  zoomBounds.minPps,
                  zoomBounds.maxPps,
                ),
              )
            }
          >
            <ZoomOutIcon />
          </button>
          <input
            aria-label="Timeline zoom"
            className="timeline-zoom-slider"
            type="range"
            min={0}
            max={1}
            step={0.001}
            value={pixelsPerSecondToSlider(
              viewport.pixelsPerSecond,
              zoomBounds.minPps,
              zoomBounds.maxPps,
            )}
            onChange={(event) => {
              const targetPps = sliderToPixelsPerSecond(
                event.currentTarget.valueAsNumber,
                zoomBounds.minPps,
                zoomBounds.maxPps,
              );
              if (
                lastZoomSliderSentPpsRef.current !== undefined &&
                Math.abs(targetPps - lastZoomSliderSentPpsRef.current) <= 1e-9
              ) {
                return;
              }
              if (!zoomSliderActiveFrameRef.current) {
                lastZoomSliderSentPpsRef.current = targetPps;
                applyZoom(targetPps);
                zoomSliderActiveFrameRef.current = true;
                zoomSliderRafRef.current = requestAnimationFrame(() => {
                  zoomSliderRafRef.current = undefined;
                  zoomSliderActiveFrameRef.current = false;
                  const trailingPps = pendingZoomSliderPpsRef.current;
                  pendingZoomSliderPpsRef.current = undefined;
                  if (trailingPps !== undefined) {
                    lastZoomSliderSentPpsRef.current = trailingPps;
                    applyZoomRef.current(trailingPps);
                  } else {
                    lastZoomSliderSentPpsRef.current = undefined;
                  }
                });
              } else {
                pendingZoomSliderPpsRef.current = targetPps;
              }
            }}
            onPointerUp={() => {
              const trailingPps = pendingZoomSliderPpsRef.current;
              pendingZoomSliderPpsRef.current = undefined;
              if (zoomSliderRafRef.current !== undefined) {
                cancelAnimationFrame(zoomSliderRafRef.current);
                zoomSliderRafRef.current = undefined;
              }
              zoomSliderActiveFrameRef.current = false;
              lastZoomSliderSentPpsRef.current = undefined;
              if (trailingPps !== undefined) {
                applyZoom(trailingPps);
              }
            }}
          />
          <button
            type="button"
            className="icon-button"
            aria-label="Zoom in"
            title="Zoom in (=)"
            onClick={() =>
              applyZoom(
                stepZoomPixelsPerSecond(
                  viewport.pixelsPerSecond,
                  'in',
                  zoomBounds.minPps,
                  zoomBounds.maxPps,
                ),
              )
            }
          >
            <ZoomInIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Fit timeline to width"
            title="Fit to width (Shift+Z)"
            aria-pressed={autoFit}
            onClick={fitToWidth}
          >
            <FitWidthIcon />
          </button>
        </div>

        <span className="timeline-toolbar-sep" aria-hidden="true" />
        <div className="timeline-toolbar-group timeline-toolbar-secondary">
          <button
            type="button"
            className="timeline-data-lanes-toggle timeline-icon-pill-toggle"
            data-testid="timeline-toggle-curves"
            aria-label="Curves"
            aria-expanded={curvesDrawerOpen}
            title="Toggle Properties and Curves drawer"
            onClick={() => setCurvesDrawerOpen((open) => !open)}
          >
            <DrawCurveIcon size={18} />
          </button>
          <button
            type="button"
            className="timeline-data-lanes-toggle timeline-icon-pill-toggle"
            data-testid="timeline-toggle-cc"
            aria-label="Captions"
            aria-expanded={ccDrawerOpen}
            title="Toggle Captions drawer"
            onClick={() => setCcDrawerOpen((open) => !open)}
          >
            <CaptionsBubbleIcon size={14} />
          </button>
        </div>
        {dataLanes !== undefined && (
          <>
            <span className="timeline-toolbar-sep" aria-hidden="true" />
            <div className="timeline-toolbar-group timeline-toolbar-secondary">
              <button
                type="button"
                className="timeline-data-lanes-toggle"
                aria-expanded={dataLanesOpen}
                title="Script, transcript, prompts, analysis, generated output, and agent changes"
                onClick={() => setDataLanesOpen((open) => !open)}
              >
                Data Lanes
                {countLaneItems(dataLanes) > 0 && (
                  <span className="timeline-data-lanes-count">{countLaneItems(dataLanes)}</span>
                )}
              </button>
            </div>
          </>
        )}
        <ActionOverflowMenu items={overflowItems} />
      </div>

      {droppedImportProgress !== undefined && onCancelDroppedImport !== undefined && (
        <DroppedImportProgress progress={droppedImportProgress} onCancel={onCancelDroppedImport} />
      )}

      <AgentPreviewBadge surface="Timeline" />

      <div className="timeline-body-row">
        <div className="timeline-tracks-frame">
          <div
            className="timeline-tracks"
            ref={scrollRef}
            data-overlay-scrollbar-inset-left={trackGutterWidthPx}
            style={
              { '--timeline-scroll-left': `${tracksScrollLeftRef.current}px` } as CSSProperties
            }
            onDragOver={handleBlankTimelineFilesDragOver}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                setFileDropIndicator(undefined);
              }
            }}
            onDrop={handleBlankTimelineFilesDrop}
            onScroll={(event) => {
              const nextScrollLeft = event.currentTarget.scrollLeft;
              tracksScrollLeftRef.current = nextScrollLeft;
              event.currentTarget.style.setProperty(
                '--timeline-scroll-left',
                `${nextScrollLeft}px`,
              );
              syncScrollImperativeDom(nextScrollLeft);
              if (scrollSettleTimerRef.current !== undefined) {
                window.clearTimeout(scrollSettleTimerRef.current);
              }
              if (
                Math.abs(nextScrollLeft - lastCommittedBucketRef.current) >=
                SCROLL_VIRTUAL_BUCKET_PX
              ) {
                const quantizedBucket =
                  Math.round(nextScrollLeft / SCROLL_VIRTUAL_BUCKET_PX) * SCROLL_VIRTUAL_BUCKET_PX;
                lastCommittedBucketRef.current = quantizedBucket;
                setTracksScrollLeft(quantizedBucket);
              }
              scrollSettleTimerRef.current = window.setTimeout(() => {
                scrollSettleTimerRef.current = undefined;
                if (!mountedRef.current) return;
                const settled = scrollRef.current?.scrollLeft ?? tracksScrollLeftRef.current;
                tracksScrollLeftRef.current = settled;
                lastCommittedBucketRef.current = settled;
                setTracksScrollLeft((prev) => (Math.abs(prev - settled) < 0.5 ? prev : settled));
              }, SCROLL_IDLE_SETTLE_MS);
            }}
          >
            <div
              className="timeline-scrub-row"
              style={{ minWidth: timelineMinWidthStyle(laneWidthPx) }}
            >
              <div className="timeline-scrub-gutter">
                <TimecodeField controls={timecodeControls} />
              </div>
              <TimelineRuler
                frameRate={composition.frameRate}
                durationUs={timelineDurationUs}
                playheadUs={playheadUs}
                viewport={zeroOriginViewport}
                widthPx={laneWidthPx}
                ticks={rulerTicks}
                onSeek={onSeek}
                onContextMenu={(timeUs, clientX, clientY) => {
                  const items = buildRulerContextMenu((t) => {
                    onAddMarker?.(t, nextTimelineMarkerLabel(markers));
                  }, timeUs);
                  setMenu({ x: clientX, y: clientY, items });
                }}
              />
              <span
                ref={playheadScrubElRef}
                className="timeline-playhead timeline-playhead--scrub"
                style={{ left: timelineOriginStyle(playheadLanePx) }}
                aria-hidden="true"
              />
            </div>
            <div className="timeline-tracks-inner" ref={laneMeasureRef}>
              <TimelineTracksGrid gridRef={gridElRef} ticks={rulerTicks} widthPx={laneWidthPx} />
              {agentPreviewDiffs.length > 0 && (
                <AgentTimelineOverlay
                  diffs={agentPreviewDiffs}
                  viewport={zeroOriginViewport}
                  tracks={agentTrackLayouts}
                />
              )}
              {marqueeRect !== undefined &&
                laneMeasureRef.current !== null &&
                (() => {
                  const inner = laneMeasureRef.current!.getBoundingClientRect();
                  return (
                    <span
                      className="timeline-marquee-selection"
                      aria-hidden="true"
                      style={{
                        left: `${marqueeRect.left - inner.left}px`,
                        top: `${marqueeRect.top - inner.top}px`,
                        width: `${Math.max(0, marqueeRect.right - marqueeRect.left)}px`,
                        height: `${Math.max(0, marqueeRect.bottom - marqueeRect.top)}px`,
                      }}
                    />
                  );
                })()}
              <span
                ref={playheadElRef}
                className="timeline-playhead"
                style={{ left: timelineOriginStyle(playheadLanePx) }}
                aria-hidden="true"
              />
              {splitToolActive && splitGuideUs !== undefined && (
                <span
                  className="timeline-split-guide"
                  style={{
                    left: timelineOriginStyle(timeToPixel(splitGuideUs, zeroOriginViewport)),
                  }}
                  aria-hidden="true"
                />
              )}
              {agentPreviewSurfaceVisible &&
                activeCompositionId === project.rootCompositionId &&
                Object.values(project.compositions).every((entry) =>
                  entry.tracks.every((track) => track.clips.length === 0),
                ) && (
                  <Suspense fallback={null}>
                    <LazyTimelineAgentWhisper
                      timelineProjectId={project.id}
                      catalogProjectId={panelContext?.joyAgentRunProjectId}
                    />
                  </Suspense>
                )}
              {visualRunwayNeeded && (
                <TimelineRunway
                  family="visual"
                  laneWidthPx={laneWidthPx}
                  onDrop={handleRunwayDrop}
                  onFilesDrop={handleRunwayFilesDrop}
                  onActivate={handleAddFromLibrary}
                />
              )}
              {visible.map((track, index) => {
                const source = composition.tracks.find((item) => item.id === track.id);
                if (source === undefined) return null;
                // The deck row follows every colour change and Undo; a local override here kept the old colour after Undo.
                const trackLabelColor = trackLabelColors?.[track.id] ?? source.labelColor;
                const trackDotDefaultColor =
                  trackLabelColor === undefined && track.family !== 'audio'
                    ? (dominantTrackClipColor(
                        source.clips.map((clip) => {
                          const kind = timelineElementKindForClip(clip, elementKinds);
                          if (
                            kind === 'video' &&
                            clip.kind === 'video' &&
                            visualProject?.assets[clip.assetId]?.kind === 'image'
                          ) {
                            return 'image';
                          }
                          return kind;
                        }),
                      ) ?? CLIP_KIND_DEFAULT_COLORS['video'])
                    : undefined;
                const trackDisplay = stableTrackDisplayById.get(track.id);
                const trackCode =
                  trackDisplay?.code ?? professionalTrackCode(track.family, track.familyIndex);
                // 5C-02: Default codes display once; custom names survive cleanly.
                const customTrackName = trackDisplay?.customName;
                const trackName = customTrackName ?? trackCode;
                const trackLabel =
                  trackName === trackCode ? trackCode : `${trackCode} ${trackName}`;
                const startsAudioStack =
                  track.family === 'audio' &&
                  (index === 0 || visible[index - 1]?.family !== 'audio');
                return (
                  <div
                    className={
                      source.clips.some((clip) => selectedIds.includes(clip.id))
                        ? `timeline-track is-selected timeline-track--${track.family}${startsAudioStack ? ' timeline-track--audio-first' : ''}`
                        : `timeline-track timeline-track--${track.family}${startsAudioStack ? ' timeline-track--audio-first' : ''}`
                    }
                    key={track.id}
                    data-track-id={track.id}
                    data-track-family={track.family}
                    data-track-label-color={trackLabelColor ?? 'default'}
                    role="group"
                    aria-roledescription="timeline track"
                    aria-label={`${trackLabel} track`}
                    style={{
                      height:
                        timelineTrackDensity === 'small'
                          ? Math.round(timelineTrackRowHeightPx(track) * 0.5)
                          : timelineTrackRowHeightPx(track),
                    }}
                  >
                    <div
                      className="timeline-track-header"
                      data-track-id={track.id}
                      draggable={colorMenuTrackId !== track.id}
                      aria-roledescription="draggable timeline track"
                      onDragStart={(event) => {
                        if ((event.target as HTMLElement).closest('button') !== null) {
                          event.preventDefault();
                          return;
                        }
                        activeTrackDragRef.current = { trackId: track.id, family: track.family };
                        event.dataTransfer.effectAllowed = 'move';
                        event.dataTransfer.setData(
                          'application/x-joy-timeline-track',
                          JSON.stringify({ trackId: track.id, family: track.family }),
                        );
                      }}
                      onDragEnd={() => {
                        activeTrackDragRef.current = undefined;
                      }}
                      onDragOver={(event) => {
                        if (!event.dataTransfer.types.includes('application/x-joy-timeline-track'))
                          return;
                        if (activeTrackDragRef.current?.family !== track.family) {
                          event.dataTransfer.dropEffect = 'none';
                          return;
                        }
                        event.preventDefault();
                        event.dataTransfer.dropEffect = 'move';
                      }}
                      onDrop={(event) => {
                        if (activeTrackDragRef.current?.family !== track.family) return;
                        const raw = event.dataTransfer.getData('application/x-joy-timeline-track');
                        if (!raw) return;
                        event.preventDefault();
                        try {
                          const payload = JSON.parse(raw) as { trackId?: string; family?: string };
                          if (payload.family !== track.family || payload.trackId === undefined) {
                            showToast?.('Visual and audio rows cannot be interleaved.', 'info');
                            return;
                          }
                          reorderTrack(payload.trackId, track.id);
                        } catch {
                          // Ignore malformed native drag payloads.
                        }
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        const items = buildTrackHeaderContextMenu(
                          () => {},
                          () =>
                            onDispatch({
                              label: `Remove ${trackName}`,
                              commands: [
                                {
                                  type: 'timeline.removeTrack',
                                  payload: {
                                    compositionId: composition.id,
                                    trackId: source.id,
                                  },
                                },
                              ],
                            }),
                          (visible: boolean) => setVisibility(track.id, visible),
                          source.enabled ?? true,
                          source.clips.length === 0 &&
                            composition.tracks.length > 1 &&
                            !track.locked,
                        );
                        setMenu({ x: event.clientX, y: event.clientY, items });
                      }}
                    >
                      <div className="timeline-track-label" title={trackLabel}>
                        <span
                          className="timeline-track-family-icon"
                          data-track-family-icon={track.family}
                          aria-hidden="true"
                        >
                          {track.family === 'audio' ? <MusicNoteIcon /> : <VideoIcon />}
                        </span>
                        {trackDisplay?.hasActiveDsp === true && (
                          <span
                            className="timeline-track-dsp-dot"
                            data-track-dsp-active="true"
                            title={`Active DSP (${trackDisplay.activeDspCount})`}
                            aria-label={`${trackCode} has active DSP`}
                          />
                        )}
                      </div>
                      <div
                        className="timeline-track-controls"
                        aria-label={`${trackCode} track controls`}
                      >
                        <button
                          type="button"
                          className="timeline-track-kind-icon timeline-track-kind-button"
                          title="Change track color"
                          aria-label={`Change label color for ${trackName}`}
                          aria-description={`Current color: ${trackLabelColor ?? 'default'}`}
                          aria-haspopup="menu"
                          aria-expanded={colorMenuTrackId === track.id}
                          onClick={handleTrackColorClick}
                        >
                          <span
                            className="timeline-track-color-swatch timeline-track-color-trigger-dot"
                            data-color={trackLabelColor ?? 'default'}
                            style={
                              trackDotDefaultColor !== undefined
                                ? ({ '--track-dot-default': trackDotDefaultColor } as CSSProperties)
                                : undefined
                            }
                            aria-hidden="true"
                          />
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          aria-pressed={track.locked}
                          aria-label={`${track.locked ? 'Unlock' : 'Lock'} ${trackCode}`}
                          title={track.locked ? 'Unlock track' : 'Lock track'}
                          onClick={() => toggle(track.id, 'locked')}
                        >
                          {track.locked ? <LockIcon /> : <UnlockIcon />}
                        </button>
                        <TimelineTrackVisibilityButton
                          trackLabel={trackCode}
                          visible={track.visible}
                          onToggle={(visible) => setVisibility(track.id, visible)}
                        />
                        <button
                          type="button"
                          className="icon-button"
                          aria-pressed={track.muted === true}
                          aria-label={`${track.muted ? 'Unmute' : 'Mute'} ${trackCode}`}
                          title={track.muted ? 'Unmute track' : 'Mute track'}
                          onClick={() => toggle(track.id, 'muted')}
                        >
                          {track.muted ? <MuteIcon /> : <SpeakerOnIcon />}
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          aria-pressed={track.solo}
                          aria-label={`${track.solo ? 'Unsolo' : 'Solo'} ${trackCode}`}
                          title={track.solo ? 'Unsolo track' : 'Solo track'}
                          onClick={() => toggle(track.id, 'solo')}
                        >
                          <SoloIcon active={track.solo} />
                        </button>
                        {colorMenuTrackId === track.id && (
                          <TimelineTrackColorMenu
                            current={trackLabelColor}
                            trigger={colorMenuTriggerRef.current}
                            onSelect={(labelColor?: TimelineTrackLabelColor) => {
                              onDispatch({
                                label: `Color ${trackName}`,
                                commands: [
                                  {
                                    type: 'timeline.setTrackLabelColor',
                                    payload: {
                                      compositionId: composition.id,
                                      trackId: track.id,
                                      ...(labelColor === undefined ? {} : { labelColor }),
                                    },
                                  },
                                ],
                              });
                            }}
                            onClose={() => setColorMenuTrackId(undefined)}
                          />
                        )}
                      </div>
                    </div>
                    <span
                      className="timeline-lane"
                      data-track-id={track.id}
                      data-editor-pointer-dnd-target="timeline-track"
                      role={
                        onRelinkMissing !== undefined &&
                        liveConfirmedMissingAssetIds !== undefined &&
                        source.clips.some((clip) =>
                          isClipMissing(clip, liveConfirmedMissingAssetIds),
                        )
                          ? 'group'
                          : 'button'
                      }
                      tabIndex={0}
                      aria-label={`Insert media on ${trackCode} track`}
                      aria-keyshortcuts="Enter Space"
                      title={`Insert media on ${trackCode} track (Enter or Space)`}
                      style={{ minWidth: `${laneWidthPx}px` }}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter' && event.key !== ' ') return;
                        // Only the lane itself is the "Insert media" button. A key from a clip, a trim handle or any
                        // other control inside the lane bubbles up here: it is theirs (or the editor transport's, for
                        // Space), so it must not be marked as handled and must not open the library.
                        if (event.target !== event.currentTarget) return;
                        event.preventDefault();
                        handleAddFromLibrary();
                      }}
                      onClick={(event) => {
                        // Empty tracks need a visible activation path; populated
                        // lanes keep click-to-seek behavior in the timeline.
                        if (event.target === event.currentTarget && source.clips.length === 0) {
                          handleAddFromLibrary();
                        }
                      }}
                      onPointerDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (splitToolActive) {
                          setSplitGuideUs(undefined);
                          return;
                        }
                        if (selectToolActive) {
                          beginMarquee(event);
                          return;
                        }
                        seekFromLane(event);
                      }}
                      onPointerMove={(event) => {
                        updateMarquee(event);
                        if (marqueeRef.current !== null) return;
                        if (!splitToolActive) return;
                        const rect = event.currentTarget.getBoundingClientRect();
                        const localX = event.clientX - rect.left;
                        const rawUs = pixelToTime(localX, {
                          originUs: 0,
                          pixelsPerSecond: viewport.pixelsPerSecond,
                        });
                        const snapped = frameStartUs(
                          nearestFrameIndex(rawUs, composition.frameRate),
                          composition.frameRate,
                        );
                        const source = composition.tracks.find((t) => t.id === track.id);
                        if (source === undefined) return;
                        const clip = source.clips.find((c) => {
                          const end = c.startUs + c.durationUs;
                          return snapped > c.startUs + frameUs && snapped < end - frameUs;
                        });
                        if (clip) {
                          setSplitGuideUs(snapped);
                        } else {
                          setSplitGuideUs(undefined);
                        }
                      }}
                      onPointerLeave={() => {
                        if (splitToolActive) setSplitGuideUs(undefined);
                      }}
                      onPointerUp={(event) => endMarquee(event)}
                      onPointerCancel={(event) => endMarquee(event, true)}
                      onDragOver={(event) => {
                        if (event.dataTransfer.types.includes('Files')) {
                          event.preventDefault();
                          event.stopPropagation();
                          event.dataTransfer.dropEffect = track.locked ? 'none' : 'copy';
                          const rect = event.currentTarget.getBoundingClientRect();
                          setFileDropIndicator({
                            trackId: track.id,
                            timeUs: timelineDropTimeAt(event.clientX, rect),
                            newTrack: false,
                          });
                          return;
                        }
                        if (
                          !event.dataTransfer.types.includes(JOY_MEDIA_ASSET_DND) &&
                          !event.dataTransfer.types.includes('application/x-joy-effect') &&
                          !event.dataTransfer.types.includes('application/x-joy-transition')
                        )
                          return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = track.locked ? 'none' : 'copy';

                        const rect = event.currentTarget.getBoundingClientRect();
                        const dropUs = pixelToTime(event.clientX - rect.left, {
                          originUs: 0,
                          pixelsPerSecond: viewport.pixelsPerSecond,
                        });
                        const hitClip = source.clips.find(
                          (c: Clip) => dropUs >= c.startUs && dropUs <= c.startUs + c.durationUs,
                        );
                        setDragEffectOverClipId(hitClip?.id ?? null);
                      }}
                      onDragLeave={(event) => {
                        setDragEffectOverClipId(null);
                        if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                          setFileDropIndicator((current) =>
                            current?.trackId === track.id ? undefined : current,
                          );
                        }
                      }}
                      onDrop={(event) => {
                        if (
                          event.dataTransfer.types.includes('Files') ||
                          event.dataTransfer.files.length > 0
                        ) {
                          event.preventDefault();
                          event.stopPropagation();
                          setFileDropIndicator(undefined);
                          if (track.locked) {
                            showToast?.(
                              'This track is locked. Unlock it before dropping files.',
                              'info',
                            );
                            return;
                          }
                          const rect = event.currentTarget.getBoundingClientRect();
                          deliverFilesDrop(Array.from(event.dataTransfer.files), {
                            surface: 'timeline',
                            timeUs: timelineDropTimeAt(event.clientX, rect),
                            trackId: track.id,
                            newTrack: false,
                          });
                          return;
                        }
                        event.preventDefault();
                        if (track.locked) return;
                        setDragEffectOverClipId(null);

                        // Effect drop
                        const effectRaw = event.dataTransfer.getData('application/x-joy-effect');
                        if (effectRaw) {
                          try {
                            const payload = JSON.parse(effectRaw) as {
                              kind: string;
                              effectId: string;
                              source: string;
                            };
                            const rect = event.currentTarget.getBoundingClientRect();
                            const dropUs = pixelToTime(event.clientX - rect.left, {
                              originUs: 0,
                              pixelsPerSecond: viewport.pixelsPerSecond,
                            });
                            const source = composition.tracks.find((t) => t.id === track.id);
                            if (source === undefined) return;
                            const clip = source.clips.find((c) => {
                              const end = c.startUs + c.durationUs;
                              return dropUs >= c.startUs && dropUs <= end;
                            });
                            if (clip) {
                              onEffectDrop?.(payload.effectId, clip.id, track.id);
                            }
                            return;
                          } catch {
                            /* ignore malformed */
                          }
                        }

                        // Transition drop
                        const transitionRaw = event.dataTransfer.getData(
                          'application/x-joy-transition',
                        );
                        if (transitionRaw) {
                          try {
                            const payload = JSON.parse(transitionRaw) as {
                              kind: string;
                              transitionId: string;
                              source: string;
                            };
                            const rect = event.currentTarget.getBoundingClientRect();
                            const dropUs = pixelToTime(event.clientX - rect.left, {
                              originUs: 0,
                              pixelsPerSecond: viewport.pixelsPerSecond,
                            });
                            const source = composition.tracks.find((t) => t.id === track.id);
                            if (source === undefined) return;
                            const sorted = [...source.clips].sort((a, b) => a.startUs - b.startUs);
                            // Find the clip boundary nearest the drop point. Accept the drop
                            // (a) within a small tolerance of the boundary for contiguous clips,
                            // or (b) anywhere inside a real gap between two clips. The old code
                            // required the drop time to land exactly on a gap, which made it
                            // impossible to drop onto two contiguous clips (their shared
                            // boundary is a single instant).
                            const usPerPx =
                              viewport.pixelsPerSecond > 0
                                ? 1_000_000 / viewport.pixelsPerSecond
                                : 1_000_000;
                            const toleranceUs = 6 * usPerPx;
                            for (let i = 0; i < sorted.length - 1; i++) {
                              const left = sorted[i]!;
                              const right = sorted[i + 1]!;
                              const leftEnd = left.startUs + left.durationUs;
                              if (right.startUs < leftEnd) continue; // overlap — not a clean boundary
                              const inGap = dropUs >= leftEnd && dropUs <= right.startUs;
                              const nearBoundary =
                                Math.abs(dropUs - leftEnd) <= toleranceUs ||
                                Math.abs(dropUs - right.startUs) <= toleranceUs;
                              if (inGap || (right.startUs === leftEnd && nearBoundary)) {
                                onTransitionDrop?.(
                                  payload.transitionId,
                                  left.id,
                                  right.id,
                                  track.id,
                                );
                                return;
                              }
                            }
                          } catch {
                            /* ignore malformed */
                          }
                        }

                        // Existing media asset drop
                        const raw = event.dataTransfer.getData(JOY_MEDIA_ASSET_DND);
                        if (!raw) return;
                        try {
                          const asset = JSON.parse(raw) as {
                            assetId: string;
                            kind: string;
                            displayName?: string;
                            descriptor?: { readonly durationUs?: number };
                          };
                          const rect = event.currentTarget.getBoundingClientRect();
                          const dropUs = pixelToTime(event.clientX - rect.left, {
                            originUs: 0,
                            pixelsPerSecond: viewport.pixelsPerSecond,
                          });
                          deliverHtmlDraggedAssetDrop(asset, (resolved) =>
                            insertAssetOnTrackRef.current(track.id, resolved, dropUs),
                          );
                        } catch {
                          /* ignore malformed payload */
                        }
                      }}
                    >
                      {timelineGapsForClips(source.clips, frameUs).map((gap) => {
                        const gapKey = gapSelectionKey(track.id, gap);
                        return (
                          <TimelineGapIndicator
                            key={gapKey}
                            trackId={track.id}
                            gap={gap}
                            trackLabel={`${trackCode} ${trackName}`}
                            viewport={zeroOriginViewport}
                            selected={selectedGapKey === gapKey}
                            locked={track.locked === true}
                            onSelect={(nextKey) => {
                              if (nextKey !== undefined) onClearSelection();
                              setSelectedGapKey(nextKey);
                            }}
                            onRippleDeleteGap={dispatchRippleDeleteGap}
                          />
                        );
                      })}
                      {fileDropIndicator?.trackId === track.id && (
                        <span
                          className="timeline-file-drop-indicator"
                          style={{
                            left: `${timeToPixel(fileDropIndicator.timeUs, zeroOriginViewport)}px`,
                          }}
                          aria-hidden="true"
                        />
                      )}
                      {index === 0 &&
                        markers.map((marker) => {
                          const selected = selectedMarkerId === marker.id;
                          return (
                            <div
                              key={marker.id}
                              className={
                                selected ? 'timeline-marker is-selected' : 'timeline-marker'
                              }
                              style={{
                                left: `${timeToPixel(marker.timeUs, zeroOriginViewport)}px`,
                              }}
                            >
                              <button
                                type="button"
                                className="timeline-marker-hit"
                                aria-pressed={selected}
                                title={`${marker.label} — Delete to remove`}
                                aria-label={`${marker.label}. Delete to remove.`}
                                onClick={() => {
                                  onClearSelection();
                                  selectMarker(marker.id);
                                  onSeek(marker.timeUs);
                                }}
                                onContextMenu={(event) => {
                                  event.preventDefault();
                                  removeMarker(marker.id);
                                }}
                              >
                                <TimelineMarkerIcon />
                              </button>
                              <button
                                type="button"
                                className="timeline-marker-remove"
                                aria-label={`Remove ${marker.label}`}
                                title="Remove marker"
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  removeMarker(marker.id);
                                }}
                              >
                                <CloseIcon />
                              </button>
                            </div>
                          );
                        })}
                      {movePreview?.landings
                        .filter((landing) => landing.targetTrackId === track.id)
                        .map((landing) => (
                          <div
                            key={`ghost-${landing.clipId}`}
                            className={`timeline-move-ghost${movePreview.refusal === undefined ? '' : ' is-refused'}`}
                            data-move-ghost={landing.clipId}
                            data-start-us={landing.startUs}
                            role="presentation"
                            style={{
                              left: `${timeToPixel(landing.startUs, zeroOriginViewport)}px`,
                              width: `${Math.max(6, (landing.durationUs * viewport.pixelsPerSecond) / 1_000_000 - 1)}px`,
                            }}
                          />
                        ))}
                      {track.id === linkedAudioInputs.a1TrackId && (
                        <TimelineLinkedAudioStrips
                          cacheScope={mediaCacheScope}
                          inputs={linkedAudioInputs}
                          viewport={viewport}
                          muted={track.muted === true}
                          isClipMuted={(clipId) =>
                            Boolean(panelContext?.audioState?.clips[clipId]?.mute)
                          }
                          loadAssetBlob={panelContext?.loadProjectAssetBlob}
                          getProjectWaveformWitness={
                            mediaCacheScope === panelContext?.session?.timelineMediaCacheScope
                              ? panelContext?.getProjectWaveformWitness
                              : undefined
                          }
                          visibleRangeUs={linkedAudioVisibleRange}
                        />
                      )}
                      {source.clips.map((clip) => {
                        const clipRateStretch = rateStretchFor(track.id, clip.id);
                        return (
                          <TimelineClip
                            key={clip.id}
                            trackId={track.id}
                            compactDensity={timelineTrackDensity === 'small'}
                            cacheScope={mediaCacheScope}
                            clip={clip}
                            projectWaveform={
                              clip.kind === 'video' &&
                              mediaCacheScope === panelContext?.session?.timelineMediaCacheScope
                                ? panelContext?.getProjectWaveformWitness?.(clip.assetId)
                                : undefined
                            }
                            elementKind={timelinePresentationKindForClip(
                              clip,
                              elementKinds,
                              visualProject,
                              presentationBindings?.[clip.id],
                            )}
                            dispatcher={clipDispatcher}
                            trimAsset={trimAssetFor(track.id, clip)}
                            childDurationUs={
                              clip.kind === 'composition'
                                ? project.compositions[clip.compositionId]?.durationUs
                                : undefined
                            }
                            canRateStretch={clipRateStretch !== undefined}
                            rateStretchKey={clipRateStretch?.readKey()}
                            {...(clipEffectFlags[clip.id] === undefined
                              ? {}
                              : { effectFlags: clipEffectFlags[clip.id] })}
                            {...(panelContext?.loadProjectAssetBlob === undefined
                              ? {}
                              : { loadAssetBlob: panelContext.loadProjectAssetBlob })}
                            {...(clip.kind !== 'composition' &&
                            assetDisplayNames?.[clip.assetId] !== undefined
                              ? { displayName: assetDisplayNames[clip.assetId] }
                              : {})}
                            {...(clip.kind !== 'composition' &&
                            missingAssetIds !== undefined &&
                            isClipMissing(clip, missingAssetIds)
                              ? {
                                  missingName: assetDisplayNames?.[clip.assetId] ?? 'this file',
                                  canRelinkMissing:
                                    onRelinkMissing !== undefined &&
                                    liveConfirmedMissingAssetIds !== undefined &&
                                    isClipMissing(clip, liveConfirmedMissingAssetIds),
                                }
                              : {})}
                            selected={selectedIds.includes(clip.id)}
                            isDragOver={dragEffectOverClipId === clip.id}
                            maxStartUs={timelineDurationUs - clip.durationUs}
                            viewport={zeroOriginViewport}
                            locked={track.locked}
                            laneIndex={index}
                            splitToolActive={splitToolActive}
                            frameUs={frameUs}
                            frameRate={composition.frameRate}
                            editTool={editTool}
                            snapping={snapping}
                            {...(() => {
                              const clipAudio = panelContext?.audioState?.clips[clip.id];
                              const gainLinear = clipAudio?.gain ?? 1;
                              const clipGainDb =
                                gainLinear > 0
                                  ? Math.max(-60, Math.min(12, 20 * Math.log10(gainLinear)))
                                  : -60;
                              return {
                                clipGainDb,
                                clipFadeInUs: clipAudio?.fadeInUs ?? 0,
                                clipFadeOutUs: clipAudio?.fadeOutUs ?? 0,
                                clipMuted: track.muted === true || clipAudio?.mute === true,
                                hasAudioOverlayCommit: panelContext?.setAudioState !== undefined,
                              };
                            })()}
                          />
                        );
                      })}
                      {source.clips
                        .slice()
                        .sort((left, right) => left.startUs - right.startUs)
                        .map((right, index, ordered) => {
                          if (index === 0) return null;
                          const left = ordered[index - 1];
                          if (
                            left === undefined ||
                            left.startUs + left.durationUs !== right.startUs ||
                            transitions.some(
                              (transition) =>
                                transition.trackId === source.id &&
                                transition.leftClipId === left.id &&
                                transition.rightClipId === right.id,
                            )
                          )
                            return null;
                          return (
                            <TimelineTransitionJunction
                              key={`cut-${left.id}-${right.id}`}
                              trackId={source.id}
                              leftClipId={left.id}
                              rightClipId={right.id}
                              boundaryUs={right.startUs}
                              viewport={zeroOriginViewport}
                              onSeek={onSeek}
                            />
                          );
                        })}
                      {transitions
                        .filter(
                          (transition) =>
                            transition.trackId === source.id &&
                            source.clips.some((clip) => clip.id === transition.leftClipId) &&
                            source.clips.some((clip) => clip.id === transition.rightClipId),
                        )
                        .map((transition) => {
                          const right = source.clips.find(
                            (clip) => clip.id === transition.rightClipId,
                          );
                          if (right === undefined) return null;
                          return (
                            <TimelineTransitionJunction
                              key={transition.id}
                              transition={transition}
                              trackId={transition.trackId}
                              leftClipId={transition.leftClipId}
                              rightClipId={transition.rightClipId}
                              boundaryUs={right.startUs}
                              viewport={zeroOriginViewport}
                              onSeek={onSeek}
                            />
                          );
                        })}
                    </span>
                  </div>
                );
              })}

              {audioRunwayNeeded && (
                <TimelineRunway
                  family="audio"
                  laneWidthPx={laneWidthPx}
                  onDrop={handleRunwayDrop}
                  onFilesDrop={handleRunwayFilesDrop}
                  onActivate={handleAddFromLibrary}
                />
              )}

              {fileDropIndicator?.newTrack && (
                <div
                  className="timeline-file-new-track-drop"
                  onDragOver={(event) => {
                    if (!event.dataTransfer.types.includes('Files')) return;
                    event.preventDefault();
                    event.stopPropagation();
                    event.dataTransfer.dropEffect = 'copy';
                    const axis = event.currentTarget
                      .closest('.timeline-tracks-inner')
                      ?.querySelector('.timeline-tracks-grid');
                    const rect =
                      axis?.getBoundingClientRect() ?? event.currentTarget.getBoundingClientRect();
                    setFileDropIndicator({
                      timeUs: timelineDropTimeAt(event.clientX, rect),
                      newTrack: true,
                    });
                  }}
                  onDrop={(event) => {
                    if (
                      !event.dataTransfer.types.includes('Files') &&
                      event.dataTransfer.files.length === 0
                    )
                      return;
                    event.preventDefault();
                    event.stopPropagation();
                    const axis = event.currentTarget
                      .closest('.timeline-tracks-inner')
                      ?.querySelector('.timeline-tracks-grid');
                    const rect =
                      axis?.getBoundingClientRect() ?? event.currentTarget.getBoundingClientRect();
                    const timeUs = timelineDropTimeAt(event.clientX, rect);
                    setFileDropIndicator(undefined);
                    deliverFilesDrop(Array.from(event.dataTransfer.files), {
                      surface: 'timeline',
                      timeUs,
                      newTrack: true,
                    });
                  }}
                >
                  Drop files to create a new track
                  <span
                    className="timeline-file-drop-indicator"
                    style={{
                      left: `${timeToPixel(fileDropIndicator.timeUs, zeroOriginViewport)}px`,
                    }}
                    aria-hidden="true"
                  />
                </div>
              )}

              {selectedObject !== undefined && onPropertyDispatch !== undefined && (
                <TimelinePropertyLanes
                  object={selectedObject}
                  project={visualProject}
                  playheadUs={playheadUs}
                  frameUs={frameUs}
                  frameRate={composition.frameRate}
                  pixelsPerSecond={viewport.pixelsPerSecond}
                  laneWidthPx={laneWidthPx}
                  scrollLeft={tracksScrollLeft}
                  viewportWidthPx={Math.max(1, tracksViewportWidthPx)}
                  showAnimatedOnly={showAnimatedProperties}
                  onShowAnimatedOnlyChange={setShowAnimatedProperties}
                  onSeek={onSeek}
                  onDispatch={onPropertyDispatch}
                />
              )}

              {dataLanesOpen &&
                dataLanes !== undefined &&
                artifacts !== undefined &&
                onDispatchArtifacts !== undefined && (
                  <DataLaneDrawer
                    lanes={dataLanes}
                    artifacts={artifacts}
                    laneWidthPx={laneWidthPx}
                    playheadUs={playheadUs}
                    timeToPixel={(timeUs) => timeToPixel(timeUs, zeroOriginViewport)}
                    onDispatchArtifacts={onDispatchArtifacts}
                    onSeek={onSeek}
                  />
                )}
            </div>
          </div>
        </div>
        <TimelineMasterMeter
          readSnapshot={() =>
            panelContext?.readMasterMeterSnapshot?.() ??
            measureStereoBlock(new Float32Array(0), new Float32Array(0))
          }
          active={panelContext?.state?.playing ?? false}
          mixerOpen={mixerOpen}
          meterHandleRef={meterHandleRef}
          onResetOverload={() => {
            panelContext?.resetMasterMeterOverload?.();
            meterHandleRef.current?.clearLatchVisuals();
          }}
          onToggleMixer={(anchor) => {
            mixerAnchorRef.current = anchor;
            setMixerOpen((open) => !open);
          }}
        />
      </div>

      {mixerOpen && (
        <TimelineAudioMixerPopover
          open={mixerOpen}
          projectId={project.id}
          audioState={panelContext?.audioState ?? audioStateFromProject(visualProject ?? {})}
          tracks={(() => {
            const activeAudio =
              panelContext?.audioState ?? audioStateFromProject(visualProject ?? {});
            return tracks
              .filter((viewTrack) => {
                if (viewTrack.family === 'audio') return true;
                const source = composition.tracks.find((item) => item.id === viewTrack.id);
                return (
                  source?.clips.some((clip) => {
                    const kind = timelineElementKindForClip(clip, elementKinds);
                    return kind === 'video' || kind === 'audio';
                  }) ?? false
                );
              })
              .map<MixerTrackDescriptor>((viewTrack) => {
                const display = stableTrackDisplayById.get(viewTrack.id);
                const badge =
                  display?.code ?? professionalTrackCode(viewTrack.family, viewTrack.familyIndex);
                const audioBus = activeAudio.buses.find(
                  (bus) => bus.track?.trackId === viewTrack.id,
                );
                return {
                  trackId: viewTrack.id,
                  badge,
                  name: display?.customName ?? badge,
                  kind: viewTrack.family === 'audio' ? 'audio' : 'embedded-video',
                  muted: viewTrack.muted,
                  solo: viewTrack.solo,
                  gain: audioBus?.gain ?? 1,
                  pan: audioBus?.pan ?? 0,
                };
              });
          })()}
          anchorEl={mixerAnchorRef.current}
          onAudioStateChange={(next) => {
            panelContext?.setAudioState(next);
          }}
          onTrackPatch={(trackId, patch) => {
            const shownTrack = trackCodeFor(trackId);
            if (patch.muted !== undefined) {
              onDispatch({
                label: patch.muted ? `Mute ${shownTrack}` : `Unmute ${shownTrack}`,
                commands: [
                  {
                    type: 'timeline.setTrackMuted',
                    payload: { compositionId: composition.id, trackId, muted: patch.muted },
                  },
                ],
              });
            }
            if (patch.solo !== undefined) {
              onDispatch({
                label: patch.solo ? `Solo ${shownTrack}` : `Unsolo ${shownTrack}`,
                commands: [
                  {
                    type: 'timeline.setTrackSolo',
                    payload: { compositionId: composition.id, trackId, solo: patch.solo },
                  },
                ],
              });
            }
            if (patch.muted !== undefined || patch.solo !== undefined) {
              const exists = trackFlags.some((item) => item.id === trackId);
              const nextTrackFlags = exists
                ? trackFlags.map((item) =>
                    item.id === trackId
                      ? {
                          ...item,
                          ...(patch.muted === undefined ? {} : { muted: patch.muted }),
                          ...(patch.solo === undefined ? {} : { solo: patch.solo }),
                        }
                      : item,
                  )
                : [
                    ...trackFlags,
                    {
                      id: trackId,
                      muted: patch.muted === true,
                      solo: patch.solo === true,
                      locked: false,
                      visible: true,
                      heightPx: TIMELINE_TRACK_MIN_HEIGHT_PX,
                    },
                  ];
              setTrackFlags(nextTrackFlags);
            }
            if (patch.gain !== undefined || patch.pan !== undefined) {
              const currentAudio =
                panelContext?.audioState ?? audioStateFromProject(visualProject ?? {});
              const hasBus = currentAudio.buses.some((bus) => bus.track?.trackId === trackId);
              const nextBuses = hasBus
                ? currentAudio.buses.map((bus) =>
                    bus.track?.trackId === trackId
                      ? {
                          ...bus,
                          ...(patch.gain === undefined ? {} : { gain: patch.gain }),
                          ...(patch.pan === undefined ? {} : { pan: patch.pan }),
                        }
                      : bus,
                  )
                : [
                    ...currentAudio.buses,
                    {
                      id: `track-${trackId}`,
                      name: trackId,
                      gain: patch.gain ?? 1,
                      pan: patch.pan ?? 0,
                      mute: false,
                      solo: false,
                      inputs: [],
                      track: { compositionId: composition.id, trackId },
                    },
                  ];
              panelContext?.setAudioState({ ...currentAudio, buses: nextBuses });
            }
          }}
          onClose={() => setMixerOpen(false)}
        />
      )}

      {curvesDrawerOpen && (
        <TimelineCurvesDrawer
          open={curvesDrawerOpen}
          mode={curvesDrawerMode}
          onModeChange={setCurvesDrawerMode}
          onClose={() => setCurvesDrawerOpen(false)}
          object={selectedObject}
          project={visualProject}
          selectedChannel={curvesChannel}
          onSelectedChannelChange={setCurvesChannel}
          durationUs={timelineDurationUs}
          playheadUs={playheadUs}
          frameUs={frameUs}
          frameRate={composition.frameRate}
          pixelsPerSecond={viewport.pixelsPerSecond}
          laneWidthPx={laneWidthPx}
          scrollLeft={tracksScrollLeft}
          viewportWidthPx={Math.max(1, tracksViewportWidthPx)}
          showAnimatedOnly={showAnimatedProperties}
          onShowAnimatedOnlyChange={setShowAnimatedProperties}
          onSeek={onSeek}
          onDispatch={onPropertyDispatch ?? (() => undefined)}
        />
      )}

      {ccDrawerOpen && (
        <TimelineCaptionsDrawer
          open={ccDrawerOpen}
          onClose={() => setCcDrawerOpen(false)}
          document={Object.values(visualProject?.captionDocuments ?? {})[0]}
          playheadUs={playheadUs}
          language={ccLanguage}
          onLanguageChange={setCcLanguage}
          asrModel={ccModel}
          onAsrModelChange={setCcModel}
          onSelectSegment={(_, seekTimeUs) => onSeek(seekTimeUs)}
          onAddCue={(atUs) => {
            if (visualProject === undefined || panelContext === undefined) return;
            const existingDocs = visualProject.captionDocuments ?? {};
            const existingDoc = Object.values(existingDocs)[0];
            const docId = existingDoc?.id ?? 'captions-default';
            const nextSegId = `cue-${Date.now().toString(36)}`;
            const baseDoc = existingDoc ?? {
              id: docId,
              language: ccLanguage,
              direction: ccLanguage === 'fa' ? ('rtl' as const) : ('ltr' as const),
              speakers: [],
              segments: [],
              words: {},
            };
            const nextDoc = {
              ...baseDoc,
              segments: [
                ...baseDoc.segments,
                {
                  id: nextSegId,
                  startUs: Math.max(0, Math.round(atUs)),
                  endUs: Math.max(0, Math.round(atUs)) + 2_000_000,
                  wordIds: [],
                  textOverride: 'New caption',
                },
              ],
            };
            panelContext.replaceVisualProject({
              ...visualProject,
              captionDocuments: { ...existingDocs, [docId]: nextDoc },
            });
          }}
          onUpdateCue={(segmentId, patch) => {
            if (visualProject === undefined || panelContext === undefined) return;
            const existingDocs = visualProject.captionDocuments ?? {};
            const existingDoc = Object.values(existingDocs)[0];
            if (existingDoc === undefined) return;
            const nextDoc = {
              ...existingDoc,
              segments: existingDoc.segments.map((seg) =>
                seg.id === segmentId
                  ? {
                      ...seg,
                      ...(patch.startUs === undefined ? {} : { startUs: patch.startUs }),
                      ...(patch.endUs === undefined ? {} : { endUs: patch.endUs }),
                      ...(patch.text === undefined ? {} : { textOverride: patch.text }),
                    }
                  : seg,
              ),
            };
            panelContext.replaceVisualProject({
              ...visualProject,
              captionDocuments: { ...existingDocs, [existingDoc.id]: nextDoc },
            });
          }}
          onDeleteCue={(segmentId) => {
            if (visualProject === undefined || panelContext === undefined) return;
            const existingDocs = visualProject.captionDocuments ?? {};
            const existingDoc = Object.values(existingDocs)[0];
            if (existingDoc === undefined) return;
            const nextDoc = {
              ...existingDoc,
              segments: existingDoc.segments.filter((seg) => seg.id !== segmentId),
            };
            panelContext.replaceVisualProject({
              ...visualProject,
              captionDocuments: { ...existingDocs, [existingDoc.id]: nextDoc },
            });
          }}
          onExportSubtitles={(format, content) => {
            const docId = Object.values(visualProject?.captionDocuments ?? {})[0]?.id ?? 'captions';
            downloadBrowserTextFile(`${docId}.${format}`, content);
            panelContext?.showToast?.(
              `Exported ${format.toUpperCase()} (${content.length} chars)`,
              'success',
            );
          }}
          onOpenInspectorStyling={() => {
            panelContext?.activatePanel?.('inspector');
          }}
        />
      )}

      {menu !== undefined && <TimelineContextMenu menu={menu} onClose={() => setMenu(undefined)} />}
    </article>
  );
}
