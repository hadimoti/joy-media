import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  centeredOnPoint,
  centeredView,
  defaultFlowZoom,
  FLOW_ZOOM_DEFAULT,
  visibleFractions,
  zoomAfterWheel,
  zoomAtPointer,
  type FlowView,
} from './flow-zoom.js';
import type { TransitionV1, WorkflowGraphV2 } from '@joy-media/project-schema';
import type { CommandTransaction, GraphTransaction } from '@joy-media/commands';
import {
  fitPixelsPerSecond,
  toggleTrackFlag,
  type TimelineTrackView,
  type TimelineViewport,
} from '@joy-media/timeline-engine';
import {
  computeAnchoredZoomScrollLeft,
  computeTimelineZoomBounds,
  pixelsPerSecondToSlider,
  sliderToPixelsPerSecond,
  stepZoomPixelsPerSecond,
} from './timeline-ruler-scale.js';
import { EditorPanelContext } from './editor-panel-context.js';
import { PanelShell } from './PanelShell.js';
import { WorkflowGraphEditor } from './WorkflowGraphEditor.js';
import { panelTabIconUrl } from './panel-tab-icons.js';
import {
  type DualLensEdge,
  type DualLensLane,
  type DualLensNode,
  type DualLensProjection,
} from './dual-lens-model.js';
import {
  graphNodeIdsForClips,
  timelineClipIdsForNode,
  type LensMode,
  type LensRevealRequest,
} from './dual-lens-reveal.js';
import { isTraversalKey, traverseGraph, type TraversalKey } from './graph-traversal.js';
import { TimelineCanvas, type TimelineCanvasTrack } from './TimelineCanvas.js';
import type { DroppedFilesTarget } from './timeline-media-import.js';
import { TIMELINE_TRACK_GUTTER_WIDTH_PX, timelineContentWidthPx } from './timeline-layout.js';
import { nextTimelineMarkerLabel } from './timeline-marker-id.js';
import type { BrowserKeyValueStore } from '@joy-media/project-persistence';
import {
  FitWidthIcon,
  MarkerIcon,
  PauseIcon,
  PlayIcon,
  SkipBackIcon,
  SkipForwardIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from './icons.js';

export interface DualLensPanelProps {
  /**
   * Built once by the editor and shared with the timeline, so both lenses read
   * the same projection instead of each deriving its own.
   */
  readonly projection: DualLensProjection;
  readonly playheadUs: number;
  readonly playing: boolean;
  readonly selectedClipIds: readonly string[];
  /** A `Reveal in Flow` issued from another panel. */
  readonly reveal?: LensRevealRequest;
  /** The authored workflow graph. Editing appears only when it is present. */
  readonly workflowGraph?: WorkflowGraphV2;
  readonly onSeek: (timeUs: number) => void;
  readonly onTogglePlayback: () => void;
  readonly onSelectClips: (clipIds: readonly string[]) => void;
  readonly onRevealOnTimeline: (clipIds: readonly string[]) => void;
  readonly onDispatchGraph?: (transaction: GraphTransaction) => void;
  /** Shared with TimelinePanel so Time View clip widths match the main NLE. */
  readonly timelineViewport: TimelineViewport;
  readonly onTimelineViewportChange: (next: TimelineViewport) => void;
  /** Shared lock/visibility/solo flags with the main Timeline gutter. */
  readonly trackFlags: readonly TimelineTrackView[];
  readonly onTrackFlagsChange: (next: readonly TimelineTrackView[]) => void;
  readonly compositionId: string;
  readonly onDispatch: (transaction: CommandTransaction) => void;
  readonly onAddMarker?: (timeUs: number, label: string) => void;
  readonly onRemoveMarker?: (id: string) => void;
  readonly markers?: readonly {
    readonly id: string;
    readonly timeUs: number;
    readonly label: string;
  }[];
  /** Rendered by the editor so this panel stays free of agent wiring. */
  readonly specialistReview?: ReactNode;
  readonly transitions?: readonly TransitionV1[];
  /** Root writer-gated adapter for child UI preferences. */
  readonly storage?: BrowserKeyValueStore;
  /** Files dropped from the desktop or a folder onto the Time view. */
  readonly onImportFiles?: (files: readonly File[], target: DroppedFilesTarget) => void;
}

export function DualLensPanel({
  projection,
  playheadUs,
  playing,
  selectedClipIds,
  reveal,
  workflowGraph,
  onSeek,
  onTogglePlayback,
  onSelectClips,
  onRevealOnTimeline,
  onDispatchGraph,
  timelineViewport,
  onTimelineViewportChange,
  trackFlags,
  onTrackFlagsChange,
  compositionId,
  onDispatch,
  onAddMarker,
  onRemoveMarker,
  markers = [],
  specialistReview,
  transitions = [],
  storage,
  onImportFiles,
}: DualLensPanelProps) {
  const [mode, setMode] = useState<LensMode>('time');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [focusedNodeId, setFocusedNodeId] = useState<string | undefined>(undefined);
  const advancedCount = projection.lanes.filter((lane) => lane.advanced).length;

  // Selection is highlighted, never stored: the editor owns it, and mirroring it
  // here would give the two lenses two answers to "what is selected".
  const selectedNodeIds = useMemo(
    () => new Set(graphNodeIdsForClips(projection, selectedClipIds)),
    [projection, selectedClipIds],
  );
  const selectedClipSet = useMemo(() => new Set(selectedClipIds), [selectedClipIds]);

  /** The span the selection covers, read off the projection's own clip nodes. */
  const selectionRange = useMemo(() => {
    const spans = projection.nodes.filter(
      (node) =>
        node.kind === 'clip' &&
        node.startUs !== undefined &&
        node.endUs !== undefined &&
        node.clipIds.some((clipId) => selectedClipSet.has(clipId)),
    );
    if (spans.length === 0) return undefined;
    const startUs = Math.min(...spans.map((node) => node.startUs ?? 0));
    const endUs = Math.max(...spans.map((node) => node.endUs ?? 0));
    return { startUs, durationUs: Math.max(1, endUs - startUs) };
  }, [projection, selectedClipSet]);

  // Keyed on `token` alone: revealing the same clip twice must re-fire, and
  // re-running whenever the request object is merely re-created would fight the
  // user's own mode switches.
  const revealToken = reveal?.token;
  const appliedRevealRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (reveal === undefined || revealToken === appliedRevealRef.current) return;
    appliedRevealRef.current = revealToken;
    setMode(reveal.mode);
    setFocusedNodeId(reveal.nodeId);
  }, [reveal, revealToken]);

  const focusedClipIds =
    focusedNodeId === undefined ? [] : timelineClipIdsForNode(projection, focusedNodeId);

  const selectNode = (node: DualLensNode) => {
    setFocusedNodeId(node.id);
    // Per ADR-0022 selection is not navigation: revealing a node must not move
    // the playhead, or switching lenses would silently change the Program frame.
    if (node.clipIds.length > 0) onSelectClips(node.clipIds);
  };

  return (
    <PanelShell
      title="Dual Lens"
      iconUrl={panelTabIconUrl('flow')}
      className="dual-lens-panel"
      hideHeader
    >
      <div className="dual-lens-trace" aria-live="polite">
        <span>Flow Trace</span>
        <div className="dual-lens-modes" role="tablist" aria-label="Dual Lens mode">
          {(['time', 'flow', 'split'] as const).map((candidate) => (
            <button
              key={candidate}
              type="button"
              role="tab"
              aria-selected={mode === candidate}
              onClick={() => setMode(candidate)}
            >
              {candidate[0]?.toUpperCase()}
              {candidate.slice(1)}
            </button>
          ))}
        </div>
        <strong>{projection.traceSummary}</strong>
      </div>

      <div className={mode === 'split' ? 'dual-lens-content is-split' : 'dual-lens-content'}>
        {(mode === 'time' || mode === 'split') && (
          <TimeProjection
            lanes={projection.lanes}
            durationUs={projection.durationUs}
            playheadUs={playheadUs}
            playing={playing}
            advancedOpen={advancedOpen}
            advancedCount={advancedCount}
            selectedClipIds={selectedClipSet}
            viewport={timelineViewport}
            onViewportChange={onTimelineViewportChange}
            onAdvancedToggle={() => setAdvancedOpen((open) => !open)}
            onSeek={onSeek}
            onTogglePlayback={onTogglePlayback}
            onSelectClips={onSelectClips}
            trackFlags={trackFlags}
            onTrackFlagsChange={onTrackFlagsChange}
            compositionId={compositionId}
            onDispatch={onDispatch}
            {...(onAddMarker === undefined ? {} : { onAddMarker })}
            {...(onRemoveMarker === undefined ? {} : { onRemoveMarker })}
            markers={markers}
            transitions={transitions}
            {...(onImportFiles === undefined ? {} : { onImportFiles })}
          />
        )}
        {(mode === 'flow' || mode === 'split') && (
          <FlowProjection
            nodes={projection.nodes}
            edges={projection.edges}
            traceNodeIds={projection.traceNodeIds}
            traceEdgeIds={projection.traceEdgeIds}
            selectedNodeIds={selectedNodeIds}
            focusedNodeId={focusedNodeId}
            focusedClipIds={focusedClipIds}
            onSelectNode={selectNode}
            onSeek={onSeek}
            onRevealOnTimeline={onRevealOnTimeline}
          />
        )}
      </div>

      {workflowGraph !== undefined &&
        onDispatchGraph !== undefined &&
        (mode === 'flow' || mode === 'split') && (
          <div className="dual-lens-content">
            <WorkflowGraphEditor
              graph={workflowGraph}
              onDispatch={onDispatchGraph}
              selectedClipIds={selectedClipIds}
              {...(storage === undefined ? {} : { storage })}
              {...(selectionRange === undefined ? {} : { selectionRange })}
            />
          </div>
        )}

      {specialistReview !== undefined && (mode === 'flow' || mode === 'split') && (
        <div className="dual-lens-content">{specialistReview}</div>
      )}
    </PanelShell>
  );
}

function lanesToCanvasTracks(
  lanes: readonly DualLensLane[],
  advancedOpen: boolean,
  trackFlags: readonly TimelineTrackView[],
  onToggleTrackFlag: (
    trackId: string,
    flag: 'locked' | 'visible' | 'solo',
    enabledSeed: boolean,
  ) => void,
): readonly TimelineCanvasTrack[] {
  return lanes
    .filter((lane) => !lane.advanced || advancedOpen)
    .map((lane) => {
      const sourceTrackId = lane.sourceTrackId;
      let controls: TimelineCanvasTrack['controls'];
      if (sourceTrackId !== undefined) {
        const enabled = lane.trackEnabled ?? true;
        const saved = trackFlags.find((item) => item.id === sourceTrackId);
        controls = {
          trackId: sourceTrackId,
          locked: saved?.locked ?? false,
          // Visibility mirrors the project; lock stays ephemeral and solo is durable.
          visible: enabled,
          solo: lane.trackSolo ?? saved?.solo ?? false,
          onToggle: (flag) => onToggleTrackFlag(sourceTrackId, flag, enabled),
        };
      }
      return {
        id: lane.id,
        label: lane.label,
        advanced: lane.advanced,
        ...(lane.header === undefined ? {} : { header: lane.header }),
        ...(controls === undefined ? {} : { controls }),
        items: lane.items.map((item) => {
          const timed = item.startUs !== undefined && item.endUs !== undefined;
          return {
            id: item.id,
            label: item.label,
            startUs: item.startUs ?? 0,
            endUs: item.endUs ?? item.startUs ?? 0,
            ...(item.clipId === undefined ? {} : { clipId: item.clipId }),
            ...(item.icon === undefined ? {} : { icon: item.icon }),
            ...(item.elementKind === undefined ? {} : { elementKind: item.elementKind }),
            ...(item.media === undefined ? {} : { media: item.media }),
            ...(timed ? {} : { unplaced: true as const }),
          };
        }),
      };
    });
}

function TimeProjection({
  lanes,
  durationUs,
  playheadUs,
  playing,
  advancedOpen,
  advancedCount,
  selectedClipIds,
  viewport,
  onViewportChange,
  onAdvancedToggle,
  onSeek,
  onTogglePlayback,
  onSelectClips,
  trackFlags,
  onTrackFlagsChange,
  compositionId,
  onDispatch,
  onAddMarker,
  onRemoveMarker,
  markers,
  transitions,
  onImportFiles,
}: {
  readonly onImportFiles?: (files: readonly File[], target: DroppedFilesTarget) => void;
  readonly lanes: readonly DualLensLane[];
  readonly durationUs: number;
  readonly playheadUs: number;
  readonly playing: boolean;
  readonly advancedOpen: boolean;
  readonly advancedCount: number;
  readonly selectedClipIds: ReadonlySet<string>;
  readonly viewport: TimelineViewport;
  readonly onViewportChange: (next: TimelineViewport) => void;
  readonly onAdvancedToggle: () => void;
  readonly onSeek: (timeUs: number) => void;
  readonly onTogglePlayback: () => void;
  readonly onSelectClips: (clipIds: readonly string[]) => void;
  readonly trackFlags: readonly TimelineTrackView[];
  readonly onTrackFlagsChange: (next: readonly TimelineTrackView[]) => void;
  readonly compositionId: string;
  readonly onDispatch: (transaction: CommandTransaction) => void;
  readonly onAddMarker?: (timeUs: number, label: string) => void;
  readonly onRemoveMarker?: (id: string) => void;
  readonly markers: readonly {
    readonly id: string;
    readonly timeUs: number;
    readonly label: string;
  }[];
  readonly transitions: readonly TransitionV1[];
}) {
  const panelContext = useContext(EditorPanelContext);
  const activeRate = panelContext?.timelineProject?.compositions[compositionId]?.frameRate;
  const rootRef = useRef<HTMLElement | null>(null);
  const [tracksViewportWidthPx, setTracksViewportWidthPx] = useState(0);
  const pendingZoomScrollRef = useRef<{
    readonly targetPps: number;
    readonly scrollLeft: number;
  } | null>(null);

  useEffect(() => {
    const scroll = rootRef.current?.querySelector('.timeline-tracks');
    if (!(scroll instanceof HTMLElement)) return;
    const measure = () => setTracksViewportWidthPx(scroll.clientWidth);
    if (typeof ResizeObserver === 'undefined') {
      measure();
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    return () => observer.disconnect();
  }, []);

  const tracks = useMemo(() => {
    const onToggleTrackFlag = (
      trackId: string,
      flag: 'locked' | 'visible' | 'solo',
      enabledSeed: boolean,
    ) => {
      const lane = lanes.find((item) => item.sourceTrackId === trackId);
      const currentTrack = {
        ...(trackFlags.find((item) => item.id === trackId) ?? {
          id: trackId,
          heightPx: 44,
          locked: false,
          solo: lane?.trackSolo ?? false,
        }),
        // The lane projection is derived from the schema command result.
        visible: enabledSeed,
        solo: lane?.trackSolo ?? trackFlags.find((item) => item.id === trackId)?.solo ?? false,
      };
      if (flag === 'visible') {
        // History names the track by its lane label (V1 Main Video), never by its id.
        const trackLabel = lanes.find((lane) => lane.sourceTrackId === trackId)?.label ?? 'track';
        onDispatch({
          label: currentTrack.visible ? `Hide ${trackLabel}` : `Show ${trackLabel}`,
          commands: [
            {
              type: 'property.setTrackEnabled',
              payload: {
                compositionId,
                trackId,
                enabled: !currentTrack.visible,
              },
            },
          ],
        });
      }
      if (flag === 'solo') {
        const trackLabel = lanes.find((lane) => lane.sourceTrackId === trackId)?.label ?? 'track';
        const current = currentTrack.solo === true;
        onDispatch({
          label: current ? `Unsolo ${trackLabel}` : `Solo ${trackLabel}`,
          commands: [
            {
              type: 'timeline.setTrackSolo',
              payload: { compositionId, trackId, solo: !current },
            },
          ],
        });
        return;
      }
      onTrackFlagsChange([
        ...trackFlags.filter((item) => item.id !== trackId),
        toggleTrackFlag(currentTrack, flag),
      ]);
    };
    return lanesToCanvasTracks(lanes, advancedOpen, trackFlags, onToggleTrackFlag);
  }, [lanes, advancedOpen, trackFlags, compositionId, onDispatch, onTrackFlagsChange]);

  const fitContentDurationUs = useMemo(() => {
    let maxClipEndUs = 0;
    for (const track of tracks) {
      for (const item of track.items) {
        if (!item.unplaced && item.endUs > maxClipEndUs) maxClipEndUs = item.endUs;
      }
    }
    return maxClipEndUs > 0
      ? Math.min(durationUs, Math.max(1_000_000, Math.round(maxClipEndUs * 1.04)))
      : durationUs;
  }, [tracks, durationUs]);

  const laneViewportWidthPx = timelineContentWidthPx(tracksViewportWidthPx);
  const zoomBounds = useMemo(
    () =>
      computeTimelineZoomBounds({
        timelineDurationUs: durationUs,
        fitContentDurationUs,
        laneViewportWidthPx,
        ...(activeRate ? { frameRate: activeRate } : {}),
        currentPixelsPerSecond: viewport.pixelsPerSecond,
      }),
    [durationUs, fitContentDurationUs, laneViewportWidthPx, activeRate, viewport.pixelsPerSecond],
  );
  const sliderZoomRafRef = useRef<number | undefined>(undefined);
  const pendingSliderZoomRef = useRef<number | undefined>(undefined);
  const applyZoomRef = useRef<(nextPps: number, anchorClientX?: number) => void>(() => undefined);

  useEffect(() => {
    if (viewport.pixelsPerSecond > zoomBounds.maxPps) {
      onViewportChange({ ...viewport, pixelsPerSecond: zoomBounds.maxPps });
    }
  }, [zoomBounds.maxPps, viewport, onViewportChange]);

  useEffect(
    () => () => {
      if (sliderZoomRafRef.current !== undefined) {
        cancelAnimationFrame(sliderZoomRafRef.current);
      }
    },
    [],
  );

  const applyZoom = (nextPps: number, anchorClientX?: number) => {
    const scroll = rootRef.current?.querySelector('.timeline-tracks');
    const lane = rootRef.current?.querySelector('.timeline-lane');
    const scrollClientW = scroll instanceof HTMLElement ? scroll.clientWidth : 0;
    const laneW = lane instanceof HTMLElement ? lane.clientWidth : 0;
    const effectiveLaneW = timelineContentWidthPx(scrollClientW) || laneW || scrollClientW;
    const bounds = computeTimelineZoomBounds({
      timelineDurationUs: durationUs,
      fitContentDurationUs,
      laneViewportWidthPx: effectiveLaneW,
      ...(activeRate ? { frameRate: activeRate } : {}),
      currentPixelsPerSecond: viewport.pixelsPerSecond,
    });
    const clamped = Math.min(bounds.maxPps, Math.max(bounds.minPps, nextPps));
    if (
      scroll instanceof HTMLElement &&
      scroll.clientWidth > TIMELINE_TRACK_GUTTER_WIDTH_PX &&
      Math.abs(clamped - viewport.pixelsPerSecond) > 1e-9
    ) {
      const laneWidth = scroll.clientWidth - TIMELINE_TRACK_GUTTER_WIDTH_PX;
      const anchorLaneX =
        anchorClientX === undefined
          ? undefined
          : Math.max(
              0,
              Math.min(
                laneWidth,
                anchorClientX -
                  scroll.getBoundingClientRect().left -
                  TIMELINE_TRACK_GUTTER_WIDTH_PX,
              ),
            );
      const scrollLeft = computeAnchoredZoomScrollLeft({
        currentScrollLeft: scroll.scrollLeft,
        currentPps: viewport.pixelsPerSecond,
        nextPps: clamped,
        laneViewportWidthPx: laneWidth,
        playheadUs,
        ...(anchorLaneX === undefined ? {} : { anchorLaneX }),
      });
      pendingZoomScrollRef.current = { targetPps: clamped, scrollLeft };
    } else {
      pendingZoomScrollRef.current = null;
    }
    onViewportChange({
      ...viewport,
      pixelsPerSecond: clamped,
    });
  };
  applyZoomRef.current = applyZoom;

  useLayoutEffect(() => {
    const pending = pendingZoomScrollRef.current;
    if (pending === null) return;
    if (Math.abs(viewport.pixelsPerSecond - pending.targetPps) > 1e-6) return;
    pendingZoomScrollRef.current = null;
    const scroll = rootRef.current?.querySelector('.timeline-tracks');
    if (!(scroll instanceof HTMLElement)) return;
    scroll.scrollLeft = pending.scrollLeft;
    scroll.style.setProperty('--timeline-scroll-left', `${scroll.scrollLeft}px`);
    scroll.dispatchEvent(new Event('scroll'));
  }, [viewport.pixelsPerSecond]);

  const fitToWidth = () => {
    pendingZoomScrollRef.current = null;
    const scroll = rootRef.current?.querySelector('.timeline-tracks');
    const lane = rootRef.current?.querySelector('.timeline-lane');
    const scrollClientW = scroll instanceof HTMLElement ? scroll.clientWidth : 0;
    const laneW = lane instanceof HTMLElement ? lane.clientWidth : 0;
    const width = timelineContentWidthPx(scrollClientW) || laneW;
    if (width <= 0) return;
    onViewportChange({
      ...viewport,
      pixelsPerSecond: fitPixelsPerSecond(fitContentDurationUs, width),
    });
    if (scroll instanceof HTMLElement) {
      scroll.scrollLeft = 0;
      scroll.style.setProperty('--timeline-scroll-left', '0px');
      scroll.dispatchEvent(new Event('scroll'));
    }
  };

  return (
    <section className="dual-time" aria-label="Time View" ref={rootRef}>
      <div className="dual-lens-section-heading">
        <div className="dual-time-transport" role="toolbar" aria-label="Time View transport">
          <div className="timeline-toolbar-group">
            <button
              type="button"
              className="icon-button"
              onClick={onTogglePlayback}
              aria-label={playing ? 'Pause' : 'Play'}
              title={playing ? 'Pause (Space)' : 'Play (Space)'}
            >
              {playing ? <PauseIcon /> : <PlayIcon />}
            </button>
            <button
              type="button"
              className="icon-button"
              onClick={() => onSeek(Math.max(0, playheadUs - 1_000_000))}
              aria-label="Back one second"
              title="Back 1s (←)"
            >
              <SkipBackIcon />
            </button>
            <button
              type="button"
              className="icon-button"
              onClick={() => onSeek(Math.min(durationUs, playheadUs + 1_000_000))}
              aria-label="Forward one second"
              title="Forward 1s (→)"
            >
              <SkipForwardIcon />
            </button>
          </div>
          {onAddMarker !== undefined && (
            <>
              <span className="timeline-toolbar-sep" aria-hidden="true" />
              <div className="timeline-toolbar-group">
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Add marker at playhead"
                  title="Add marker at playhead"
                  data-guide="Add marker"
                  onClick={() => onAddMarker(playheadUs, nextTimelineMarkerLabel(markers))}
                >
                  <MarkerIcon />
                </button>
              </div>
            </>
          )}
        </div>
        <div className="dual-time-heading-end">
          <button
            type="button"
            className="dual-lens-disclosure"
            aria-expanded={advancedOpen}
            onClick={onAdvancedToggle}
          >
            {advancedOpen ? 'Hide' : 'Show'} data lanes ({advancedCount})
          </button>
          <div
            className="timeline-toolbar-group timeline-toolbar-zoom"
            role="group"
            aria-label="Timeline zoom"
          >
            <button
              type="button"
              className="icon-button"
              aria-label="Zoom out"
              title="Zoom out"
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
                pendingSliderZoomRef.current = sliderToPixelsPerSecond(
                  event.currentTarget.valueAsNumber,
                  zoomBounds.minPps,
                  zoomBounds.maxPps,
                );
                if (sliderZoomRafRef.current !== undefined) return;
                sliderZoomRafRef.current = requestAnimationFrame(() => {
                  sliderZoomRafRef.current = undefined;
                  const targetPps = pendingSliderZoomRef.current;
                  pendingSliderZoomRef.current = undefined;
                  if (targetPps !== undefined) applyZoomRef.current(targetPps);
                });
              }}
            />
            <button
              type="button"
              className="icon-button"
              aria-label="Zoom in"
              title="Zoom in"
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
              title="Fit to width"
              onClick={fitToWidth}
            >
              <FitWidthIcon />
            </button>
          </div>
        </div>
      </div>
      <TimelineCanvas
        className="dual-time-canvas"
        durationUs={durationUs}
        playheadUs={playheadUs}
        viewport={viewport}
        onViewportChange={onViewportChange}
        autoFit={false}
        tracks={tracks}
        selectedClipIds={selectedClipIds}
        onSeek={onSeek}
        onSelectClips={onSelectClips}
        markers={markers}
        transitions={transitions}
        onWheelZoom={(factor, clientX) => applyZoom(viewport.pixelsPerSecond * factor, clientX)}
        {...(onRemoveMarker === undefined ? {} : { onRemoveMarker })}
        {...(onImportFiles === undefined
          ? {}
          : {
              onFilesDrop: (files, target) =>
                onImportFiles(files, {
                  surface: 'timeline',
                  timeUs: target.timeUs,
                  ...(target.trackId === undefined ? {} : { trackId: target.trackId }),
                  newTrack: target.newTrack,
                }),
            })}
      />
    </section>
  );
}

const NODE_WIDTH = 150;
const NODE_HEIGHT = 56;
const COLUMN_PITCH = 230;
const ROW_PITCH = 78;

export function FlowProjection({
  nodes,
  edges,
  traceNodeIds,
  traceEdgeIds,
  selectedNodeIds,
  focusedNodeId,
  focusedClipIds,
  onSelectNode,
  onSeek,
  onRevealOnTimeline,
}: {
  readonly nodes: readonly DualLensNode[];
  readonly edges: readonly DualLensEdge[];
  readonly traceNodeIds: ReadonlySet<string>;
  readonly traceEdgeIds: ReadonlySet<string>;
  readonly selectedNodeIds: ReadonlySet<string>;
  readonly focusedNodeId: string | undefined;
  readonly focusedClipIds: readonly string[];
  readonly onSelectNode: (node: DualLensNode) => void;
  readonly onSeek: (timeUs: number) => void;
  readonly onRevealOnTimeline: (clipIds: readonly string[]) => void;
}) {
  const graph = layoutGraph(nodes);
  const width = 900;
  const height = Math.max(250, graph.height);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  // The view is a zoom plus a translation. The wheel zooms around the pointer, a drag pans, and
  // until the user touches the view the graph stays centred in the canvas (also when it resizes).
  const [view, setView] = useState<FlowView>({ zoom: FLOW_ZOOM_DEFAULT, tx: 0, ty: 0 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
  const userMovedView = useRef(false);
  const panRef = useRef<{ x: number; y: number; tx: number; ty: number } | undefined>(undefined);

  // The box the nodes actually occupy, so "centred" means the graph and not the drawing margin.
  // Plain numbers, not an object: `layoutGraph` builds a new Map on every render, so anything
  // derived from it by identity would re-run the centring effect on every render (an update loop).
  let boxMinX = Infinity;
  let boxMinY = Infinity;
  let boxMaxX = -Infinity;
  let boxMaxY = -Infinity;
  for (const position of graph.positions.values()) {
    boxMinX = Math.min(boxMinX, position.x);
    boxMinY = Math.min(boxMinY, position.y);
    boxMaxX = Math.max(boxMaxX, position.x + NODE_WIDTH);
    boxMaxY = Math.max(boxMaxY, position.y + NODE_HEIGHT);
  }
  const hasBox = Number.isFinite(boxMinX);
  const boxX = hasBox ? boxMinX : 0;
  const boxY = hasBox ? boxMinY : 0;
  const boxWidth = hasBox ? boxMaxX - boxMinX : width;
  const boxHeight = hasBox ? boxMaxY - boxMinY : height;

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const measure = () => {
      const next = { width: canvas.clientWidth, height: canvas.clientHeight };
      // Keep the old object when nothing changed, so an equal size never causes a render.
      setCanvasSize((current) =>
        current.width === next.width && current.height === next.height ? current : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (userMovedView.current || canvasSize.width === 0) return;
    // The small default, or smaller when the whole graph would not fit the canvas height: the
    // first sight of the chart is all of it, centred.
    const box = { x: boxX, y: boxY, width: boxWidth, height: boxHeight };
    const next = centeredView(
      box,
      canvasSize.width,
      canvasSize.height,
      defaultFlowZoom(box, canvasSize.width, canvasSize.height),
    );
    setView((current) =>
      current.zoom === next.zoom && current.tx === next.tx && current.ty === next.ty
        ? current
        : next,
    );
  }, [boxX, boxY, boxWidth, boxHeight, canvasSize.width, canvasSize.height]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const current = viewRef.current;
      const newZoom = zoomAfterWheel(current.zoom, event.deltaY);
      if (newZoom === current.zoom) return;
      const rect = canvas.getBoundingClientRect();
      userMovedView.current = true;
      setView(zoomAtPointer(current, event.clientX - rect.left, event.clientY - rect.top, newZoom));
    };
    // Not passive: the wheel must zoom the graph and must not scroll anything behind it.
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, []);

  const onCanvasPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as Element).closest('.dual-flow-node') !== null) return;
    panRef.current = {
      x: event.clientX,
      y: event.clientY,
      tx: viewRef.current.tx,
      ty: viewRef.current.ty,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onCanvasPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (pan === undefined) return;
    userMovedView.current = true;
    setView({
      zoom: viewRef.current.zoom,
      tx: pan.tx + (event.clientX - pan.x),
      ty: pan.ty + (event.clientY - pan.y),
    });
  };
  const onCanvasPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    panRef.current = undefined;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const viewport = visibleFractions(view, canvasSize.width, canvasSize.height, width, height);

  // Bring a revealed node to the middle of the canvas. `positions` is read through a ref because
  // it is rebuilt on every projection change, and re-centring on each playhead tick would fight
  // the user panning the canvas.
  const positionsRef = useRef(graph.positions);
  positionsRef.current = graph.positions;
  const centerOnNode = (nodeId: string) => {
    const canvas = canvasRef.current;
    const position = positionsRef.current.get(nodeId);
    if (canvas === null || position === undefined) return;
    userMovedView.current = true;
    setView(
      centeredOnPoint(
        viewRef.current,
        position.x + NODE_WIDTH / 2,
        position.y + NODE_HEIGHT / 2,
        canvas.clientWidth,
        canvas.clientHeight,
      ),
    );
  };
  useEffect(() => {
    if (focusedNodeId !== undefined) centerOnNode(focusedNodeId);
    // centerOnNode reads refs only; re-centring follows the focused node, not every render.
  }, [focusedNodeId]);

  // Arrow keys follow edges and columns, so the connections are reachable
  // without a mouse (§12.5). Focus only — Enter still does the selecting.
  const nodeElements = useRef(new Map<string, SVGGElement>());
  const moveFocus = (fromId: string, key: TraversalKey) => {
    const nextId = traverseGraph({ nodes, edges, positions: graph.positions }, fromId, key);
    if (nextId === undefined) return false;
    const element = nodeElements.current.get(nextId);
    if (element === undefined) return false;
    element.focus();
    centerOnNode(nextId);
    return true;
  };

  const activeCount = nodes.filter((node) => traceNodeIds.has(node.id)).length;

  return (
    <section className="dual-flow" aria-label="Flow View">
      <div className="dual-lens-section-heading">
        <div>
          <strong>Flow View</strong>
          <span>
            {activeCount}/{nodes.length} active · {edges.length} links
          </span>
        </div>
        <button
          type="button"
          className="dual-lens-disclosure"
          disabled={focusedClipIds.length === 0}
          onClick={() => onRevealOnTimeline(focusedClipIds)}
        >
          Reveal on Timeline
        </button>
      </div>
      <p className="sr-only" id="dual-flow-keys">
        Use the left and right arrow keys to follow a connection, up and down to move within a
        column, Home and End for the first and last node, and Enter to select.
      </p>
      <div
        className="dual-flow-canvas"
        ref={canvasRef}
        onPointerDown={onCanvasPointerDown}
        onPointerMove={onCanvasPointerMove}
        onPointerUp={onCanvasPointerUp}
        onPointerCancel={onCanvasPointerUp}
      >
        <svg role="img" aria-label="Media and data flow graph" aria-describedby="dual-flow-keys">
          <defs>
            <marker
              id="dual-flow-arrow"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="5"
              markerHeight="5"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" />
            </marker>
          </defs>
          <g transform={`translate(${view.tx} ${view.ty}) scale(${view.zoom})`}>
            {edges.map((edge) => {
              const from = graph.positions.get(edge.from);
              const to = graph.positions.get(edge.to);
              if (from === undefined || to === undefined) return null;
              return (
                <path
                  key={edge.id}
                  className={
                    traceEdgeIds.has(edge.id) ? 'dual-flow-edge is-traced' : 'dual-flow-edge'
                  }
                  d={`M ${from.x + NODE_WIDTH} ${from.y + 28} C ${from.x + 185} ${from.y + 28}, ${to.x - 35} ${to.y + 28}, ${to.x} ${to.y + 28}`}
                  markerEnd="url(#dual-flow-arrow)"
                />
              );
            })}
            {nodes.map((node) => {
              const position = graph.positions.get(node.id);
              if (position === undefined) return null;
              const classes = ['dual-flow-node'];
              if (traceNodeIds.has(node.id)) classes.push('is-traced');
              if (selectedNodeIds.has(node.id)) classes.push('is-selected');
              if (node.id === focusedNodeId) classes.push('is-focused');
              return (
                <g
                  key={node.id}
                  ref={(element) => {
                    if (element === null) nodeElements.current.delete(node.id);
                    else nodeElements.current.set(node.id, element);
                  }}
                  className={classes.join(' ')}
                  role="button"
                  tabIndex={0}
                  aria-pressed={selectedNodeIds.has(node.id)}
                  aria-label={`${node.label}, ${node.detail}`}
                  transform={`translate(${position.x} ${position.y})`}
                  onClick={() => onSelectNode(node)}
                  onDoubleClick={() => {
                    if (node.startUs !== undefined) onSeek(node.startUs);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onSelectNode(node);
                      return;
                    }
                    if (!isTraversalKey(event.key)) return;
                    // Only swallow the key when it actually moved somewhere, so a
                    // leaf still lets the canvas scroll rather than trapping it.
                    if (moveFocus(node.id, event.key)) event.preventDefault();
                  }}
                >
                  <rect width={NODE_WIDTH} height={NODE_HEIGHT} rx="8" />
                  <text className="dual-flow-kind" x="10" y="16">
                    {node.kind.toUpperCase()}
                  </text>
                  <text className="dual-flow-label" x="10" y="34">
                    {truncate(node.label, 20)}
                  </text>
                  <text className="dual-flow-detail" x="10" y="48">
                    {truncate(node.detail, 25)}
                  </text>
                  <title>{`${node.label} — ${node.detail}`}</title>
                </g>
              );
            })}
          </g>
        </svg>
      </div>
      <FlowMinimap
        nodes={nodes}
        positions={graph.positions}
        traceNodeIds={traceNodeIds}
        focusedNodeId={focusedNodeId}
        width={width}
        height={height}
        viewport={viewport}
      />
    </section>
  );
}

/**
 * Orientation for a graph taller than its canvas. It reflects scroll position
 * rather than driving it — a draggable viewport belongs with real pan/zoom,
 * which the read-only lens does not have yet.
 */
function FlowMinimap({
  nodes,
  positions,
  traceNodeIds,
  focusedNodeId,
  width,
  height,
  viewport,
}: {
  readonly nodes: readonly DualLensNode[];
  readonly positions: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly traceNodeIds: ReadonlySet<string>;
  readonly focusedNodeId: string | undefined;
  readonly width: number;
  readonly height: number;
  readonly viewport: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  };
}) {
  const covered = viewport.width >= 1 && viewport.height >= 1;
  return (
    <div className="dual-flow-minimap" aria-hidden="true">
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="xMidYMid meet">
        {nodes.map((node) => {
          const position = positions.get(node.id);
          if (position === undefined) return null;
          const classes = ['dual-flow-minimap-node'];
          if (traceNodeIds.has(node.id)) classes.push('is-traced');
          if (node.id === focusedNodeId) classes.push('is-focused');
          return (
            <rect
              key={node.id}
              className={classes.join(' ')}
              x={position.x}
              y={position.y}
              width={NODE_WIDTH}
              height={NODE_HEIGHT}
              rx="6"
            />
          );
        })}
        {!covered && (
          <rect
            className="dual-flow-minimap-viewport"
            x={viewport.left * width}
            y={viewport.top * height}
            width={Math.min(1, viewport.width) * width}
            height={Math.min(1, viewport.height) * height}
          />
        )}
      </svg>
    </div>
  );
}

function layoutGraph(nodes: readonly DualLensNode[]): {
  readonly positions: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly height: number;
} {
  const positions = new Map<string, { x: number; y: number }>();
  const columnCounts = new Map<number, number>();
  for (const node of nodes) {
    const row = columnCounts.get(node.column) ?? 0;
    positions.set(node.id, { x: 30 + node.column * COLUMN_PITCH, y: 35 + row * ROW_PITCH });
    columnCounts.set(node.column, row + 1);
  }
  const rows = Math.max(1, ...columnCounts.values());
  return { positions, height: 70 + rows * ROW_PITCH };
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
