/**
 * Shared px-based timeline surface (ruler + grid + lanes + clips).
 * TimelinePanel (edit) and Dual Lens Time View (inspect) both render this
 * geometry so zoom/fit and clip widths stay one source of truth.
 */

import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import {
  fitPixelsPerSecond,
  pixelToTime,
  timeToPixel,
  type TimelineViewport,
} from '@joy-media/timeline-engine';
import { TimelineRuler, TimelineTracksGrid, useDevicePixelRatio } from './TimelineRuler.js';
import {
  buildPrecisionRulerTicks,
  computeAnchoredZoomScrollLeft,
  computeTimelineZoomBounds,
  computeZoomRunwayPaddingPx,
  normalizeWheelDeltaY,
  resolveAdaptiveRulerConfig,
  snapPixelToDeviceGrid,
  wheelDeltaToZoomFactor,
} from './timeline-ruler-scale.js';
import { formatTime } from './format-time.js';
import { useTimelineMarkerSelection } from './useTimelineMarkerSelection.js';
import {
  AiEffectIcon,
  CloseIcon,
  CommandIcon,
  ImageIcon,
  LockIcon,
  UnlockIcon,
  SearchIcon,
  SoloIcon,
  TimelineMarkerIcon,
  TimelineScriptTrackIcon,
} from './icons.js';
import {
  TIMELINE_END_PADDING_PX,
  TIMELINE_TRACK_GUTTER_WIDTH_PX,
  timelineContentWidthPx,
  timelineMinWidthStyle,
  timelineOriginStyle,
} from './timeline-layout.js';
import { TimelineTrackVisibilityButton } from './TimelineTrackVisibilityButton.js';
import { TimelineElementGlyph, TimelineElementMedia } from './TimelineElementVisual.js';
import type { TimelineElementKind } from './timeline-element-kind.js';
import type { TransitionV1 } from '@joy-media/project-schema';
import { TimelineTransitionJunction } from './TimelineTransitionJunction.js';
import type { ProjectWaveformWitness } from './witnessed-waveform.js';
import { EditorPanelContext } from './editor-panel-context.js';
import type { TimelineElementMediaSource } from './timeline-media.js';
import type { TimelineMediaCacheScope } from './timeline-media-cache.js';

const SCROLL_VIRTUAL_BUCKET_PX = 160;
const SCROLL_IDLE_SETTLE_MS = 120;

export type TimelineCanvasIcon =
  TimelineElementKind | 'script' | 'prompt' | 'generation' | 'agent' | 'generic';

export interface TimelineCanvasItem {
  readonly id: string;
  readonly label: string;
  readonly startUs: number;
  readonly endUs: number;
  readonly clipId?: string;
  readonly icon?: TimelineCanvasIcon;
  readonly elementKind?: TimelineElementKind;
  readonly media?: TimelineElementMediaSource;
  readonly unplaced?: boolean;
}

export interface TimelineCanvasTrack {
  readonly id: string;
  readonly label: string;
  readonly items: readonly TimelineCanvasItem[];
  readonly advanced?: boolean;
  /** When set, gutter uses the same kind-icon + code + name chrome as Timeline. */
  readonly header?: {
    readonly kind: TimelineCanvasIcon;
    readonly code: string;
    readonly name: string;
  };
  /** Lock / visibility / solo — same controls as the main Timeline gutter. */
  readonly controls?: {
    readonly trackId: string;
    readonly locked: boolean;
    readonly visible: boolean;
    readonly solo: boolean;
    readonly onToggle: (flag: 'locked' | 'visible' | 'solo') => void;
  };
}

export interface TimelineCanvasMarker {
  readonly id: string;
  readonly timeUs: number;
  readonly label: string;
}

export interface TimelineCanvasProps {
  readonly durationUs: number;
  readonly playheadUs: number;
  readonly viewport: TimelineViewport;
  readonly onViewportChange: (next: TimelineViewport) => void;
  readonly autoFit?: boolean;
  readonly tracks: readonly TimelineCanvasTrack[];
  readonly selectedClipIds: ReadonlySet<string>;
  readonly onSeek: (timeUs: number) => void;
  readonly onSelectClips: (clipIds: readonly string[]) => void;
  /** Extra class on the scroll root (e.g. dual-time shell keeps section chrome). */
  readonly className?: string;
  readonly gutterLabel?: string;
  /** Optional PNG mask URL shown before the gutter label (e.g. Layers stack). */
  readonly gutterIconSrc?: string;
  readonly markers?: readonly TimelineCanvasMarker[];
  readonly onRemoveMarker?: (id: string) => void;
  readonly transitions?: readonly TransitionV1[];
  /** Optional anchored wheel-zoom handler so parent surfaces keep zoom bounds & scroll anchor unified. */
  readonly onWheelZoom?: (factor: number, anchorClientX: number) => void;
  /** Files dropped from the desktop or a folder: on a lane (that track) or below the tracks (a new track). */
  readonly onFilesDrop?: (
    files: readonly File[],
    target: { readonly trackId?: string; readonly timeUs: number; readonly newTrack: boolean },
  ) => void;
}

function ItemGlyph({ icon }: { readonly icon: TimelineCanvasIcon | undefined }) {
  switch (icon) {
    case 'script':
      return <TimelineScriptTrackIcon />;
    case 'prompt':
      return <SearchIcon />;
    case 'generation':
      return <ImageIcon />;
    case 'agent':
      return <AiEffectIcon />;
    case 'generic':
      return <CommandIcon />;
    case 'audio':
    case 'text':
    case 'caption':
    case 'motion':
    case 'effect':
    case 'filter':
    case 'adjust':
    case 'overlay':
    case 'scene3d':
    case 'video':
      return <TimelineElementGlyph kind={icon} />;
    case undefined:
    default:
      return <TimelineElementGlyph kind="video" />;
  }
}

function elementKindForItem(item: TimelineCanvasItem): TimelineElementKind {
  if (item.elementKind !== undefined) return item.elementKind;
  switch (item.icon) {
    case 'audio':
    case 'text':
    case 'caption':
    case 'motion':
    case 'effect':
    case 'filter':
    case 'adjust':
    case 'overlay':
    case 'scene3d':
    case 'video':
      return item.icon;
    default:
      return 'video';
  }
}

function TrackHeaderChrome({
  header,
  fallbackLabel,
  controls,
}: {
  readonly header:
    | {
        readonly kind: TimelineCanvasIcon;
        readonly code: string;
        readonly name: string;
      }
    | undefined;
  readonly fallbackLabel: string;
  readonly controls:
    | {
        readonly trackId: string;
        readonly locked: boolean;
        readonly visible: boolean;
        readonly solo: boolean;
        readonly onToggle: (flag: 'locked' | 'visible' | 'solo') => void;
      }
    | undefined;
}) {
  const label =
    header === undefined ? (
      <strong title={fallbackLabel}>{fallbackLabel}</strong>
    ) : (
      <>
        <span className="track-code" dir="ltr">
          {header.code}
        </span>
        {header.name !== header.code && (
          <span className="track-name" dir="auto" title={header.name}>
            {header.name}
          </span>
        )}
      </>
    );

  if (header === undefined && controls === undefined) {
    return <div className="timeline-track-label">{label}</div>;
  }

  // Accessible names use the track code (V1, A1), never the raw track id.
  const trackId = header?.code ?? fallbackLabel;

  return (
    <>
      {header !== undefined && (
        <span
          className="timeline-track-kind-icon timeline-track-identity-icon"
          title={`${header.kind === 'scene3d' ? '3D Scene' : `${header.kind[0]?.toUpperCase() ?? ''}${header.kind.slice(1)}`} track`}
          aria-hidden="true"
        >
          <ItemGlyph icon={header.kind} />
        </span>
      )}
      <div className="timeline-track-label">{label}</div>
      {controls !== undefined && (
        <div className="timeline-track-controls" aria-label={`${trackId} track controls`}>
          <>
            <button
              type="button"
              className="icon-button"
              aria-pressed={controls.locked}
              aria-label={`${controls.locked ? 'Unlock' : 'Lock'} ${trackId}`}
              title={controls.locked ? 'Unlock track' : 'Lock track'}
              onClick={() => controls.onToggle('locked')}
            >
              {controls.locked ? <LockIcon /> : <UnlockIcon />}
            </button>
            <TimelineTrackVisibilityButton
              trackLabel={trackId}
              visible={controls.visible}
              onToggle={() => controls.onToggle('visible')}
            />
            <button
              type="button"
              className="icon-button"
              aria-pressed={controls.solo}
              aria-label={`${controls.solo ? 'Unsolo' : 'Solo'} ${trackId}`}
              title={controls.solo ? 'Unsolo track' : 'Solo track'}
              onClick={() => controls.onToggle('solo')}
            >
              <SoloIcon active={controls.solo} />
            </button>
          </>
        </div>
      )}
    </>
  );
}

function InspectClip({
  item,
  viewport,
  selected,
  hasTrailingTransition = false,
  onSelect,
  onSeek,
  loadAssetBlob,
  projectWaveform,
  cacheScope,
}: {
  readonly item: TimelineCanvasItem;
  readonly viewport: TimelineViewport;
  readonly selected: boolean;
  readonly hasTrailingTransition?: boolean;
  readonly onSelect: () => void;
  readonly onSeek: (timeUs: number) => void;
  readonly loadAssetBlob?: (assetId: string) => Promise<Blob | undefined>;
  readonly projectWaveform?: ProjectWaveformWitness | undefined;
  readonly cacheScope?: TimelineMediaCacheScope;
}) {
  const durationUs = Math.max(1, item.endUs - item.startUs);
  const leftPx = timeToPixel(item.startUs, { ...viewport, originUs: 0 });
  const widthPx = Math.max(8, durationUs * (viewport.pixelsPerSecond / 1_000_000));
  const gapPx = 1;
  const layoutWidthPx = Math.max(6, widthPx - gapPx);
  const showChrome = layoutWidthPx >= 48;
  const showDuration = layoutWidthPx >= 100;
  const durationLabel = `${(durationUs / 1_000_000).toFixed(1)}s`;
  const elementKind = elementKindForItem(item);

  return (
    <button
      type="button"
      className={`timeline-clip timeline-clip--${elementKind} timeline-clip--lane-0${hasTrailingTransition ? ' has-trailing-transition' : ''}`}
      data-element-kind={elementKind}
      aria-pressed={item.clipId === undefined ? undefined : selected}
      title={
        item.clipId === undefined
          ? item.label
          : `${item.label} — click to select, double-click to go to it`
      }
      style={{
        left: `${leftPx}px`,
        width: `${layoutWidthPx}px`,
      }}
      onClick={() => {
        if (item.clipId !== undefined) onSelect();
        else onSeek(item.startUs);
      }}
      onDoubleClick={() => onSeek(item.startUs)}
    >
      <TimelineElementMedia
        {...(cacheScope === undefined ? {} : { cacheScope })}
        kind={elementKind}
        widthPx={layoutWidthPx}
        pixelsPerSecond={viewport.pixelsPerSecond}
        waveformRenderer="canvas"
        {...(item.media === undefined ? {} : { media: item.media })}
        {...(loadAssetBlob === undefined ? {} : { loadAssetBlob })}
        projectWaveform={projectWaveform}
      />
      {showChrome && (
        <span className="timeline-clip-chrome">
          <span className="timeline-clip-icon" aria-hidden="true">
            <TimelineElementGlyph kind={elementKind} />
          </span>
          <span className="timeline-clip-label">{item.label}</span>
          {showDuration && <span className="timeline-clip-duration">{durationLabel}</span>}
        </span>
      )}
      {!showChrome && (
        <span className="timeline-clip-icon timeline-clip-icon--compact" aria-hidden="true">
          <TimelineElementGlyph kind={elementKind} />
        </span>
      )}
    </button>
  );
}

export function TimelineCanvas({
  durationUs,
  playheadUs,
  viewport,
  onViewportChange,
  autoFit = true,
  tracks,
  selectedClipIds,
  onSeek,
  onSelectClips,
  className,
  gutterLabel,
  gutterIconSrc,
  markers = [],
  onRemoveMarker,
  transitions = [],
  onWheelZoom,
  onFilesDrop,
}: TimelineCanvasProps) {
  const panelContext = useContext(EditorPanelContext);
  const [fileDropTarget, setFileDropTarget] = useState<string | undefined>(undefined);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const laneMeasureRef = useRef<HTMLDivElement | null>(null);
  const gridElRef = useRef<HTMLDivElement | null>(null);
  const playheadElRef = useRef<HTMLSpanElement | null>(null);
  const playheadScrubElRef = useRef<HTMLSpanElement | null>(null);
  const playheadLanePxRef = useRef(0);
  const { selectedMarkerId, selectMarker, removeMarker } = useTimelineMarkerSelection(markers, {
    clipSelected: selectedClipIds.size > 0,
    ...(onRemoveMarker === undefined ? {} : { onRemoveMarker }),
  });
  const safeDurationUs = Math.max(1, durationUs);
  const [visiblePx, setVisiblePx] = useState({ left: 0, width: 1920 });
  const scrollLeftRef = useRef(0);
  const lastCommittedScrollBucketRef = useRef(0);
  const scrollSettleTimerRef = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      if (scrollSettleTimerRef.current !== undefined) {
        window.clearTimeout(scrollSettleTimerRef.current);
      }
    },
    [],
  );
  const activeRate =
    panelContext?.timelineProject?.compositions[
      panelContext.activeTimelineCompositionId ?? panelContext.timelineProject.rootCompositionId
    ]?.frameRate;
  const dpr = useDevicePixelRatio();
  const previousMajorUnitsRef = useRef<number | undefined>(undefined);
  const previousRateKeyRef = useRef<string | undefined>(undefined);
  const pendingZoomScrollRef = useRef<{
    readonly targetPps: number;
    readonly scrollLeft: number;
  } | null>(null);

  const laneViewportWidthPx = timelineContentWidthPx(visiblePx.width);
  const zoomBounds = useMemo(
    () =>
      computeTimelineZoomBounds({
        timelineDurationUs: safeDurationUs,
        laneViewportWidthPx,
        ...(activeRate ? { frameRate: activeRate } : {}),
        currentPixelsPerSecond: viewport.pixelsPerSecond,
      }),
    [safeDurationUs, laneViewportWidthPx, activeRate, viewport.pixelsPerSecond],
  );
  const contentWidthPx = timeToPixel(safeDurationUs, { ...viewport, originUs: 0 });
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

  const frameRateKey = activeRate ? `${activeRate.num}/${activeRate.den}` : 'none';
  const rulerConfig = useMemo(() => {
    const previousMajorUnits =
      previousRateKeyRef.current === frameRateKey ? previousMajorUnitsRef.current : undefined;
    return resolveAdaptiveRulerConfig({
      pixelsPerSecond: viewport.pixelsPerSecond,
      ...(activeRate ? { frameRate: activeRate } : {}),
      ...(previousMajorUnits === undefined ? {} : { previousMajorUnits }),
    });
  }, [viewport.pixelsPerSecond, activeRate, frameRateKey]);
  useLayoutEffect(() => {
    previousRateKeyRef.current = frameRateKey;
    previousMajorUnitsRef.current = rulerConfig.majorUnits;
  }, [frameRateKey, rulerConfig.majorUnits]);

  const rulerTicks = useMemo(
    () =>
      buildPrecisionRulerTicks({
        durationUs: safeDurationUs,
        visiblePx,
        ...(activeRate ? { frameRate: activeRate } : {}),
        pixelsPerSecond: viewport.pixelsPerSecond,
        originUs: 0,
        config: rulerConfig,
        devicePixelRatio: dpr,
      }),
    [safeDurationUs, viewport.pixelsPerSecond, visiblePx, activeRate, rulerConfig, dpr],
  );

  const syncScrollImperativeDom = (scrollLeft: number) => {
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
  };

  useLayoutEffect(() => {
    const pending = pendingZoomScrollRef.current;
    if (pending === null) return;
    if (Math.abs(viewport.pixelsPerSecond - pending.targetPps) > 1e-6) return;
    pendingZoomScrollRef.current = null;
    const scroller = scrollRef.current;
    if (scroller === null) return;
    scroller.scrollLeft = pending.scrollLeft;
    scrollLeftRef.current = scroller.scrollLeft;
    lastCommittedScrollBucketRef.current = scroller.scrollLeft;
    scroller.style.setProperty('--timeline-scroll-left', `${scroller.scrollLeft}px`);
    syncScrollImperativeDom(scroller.scrollLeft);
    setVisiblePx((current) =>
      Math.abs(current.left - scroller.scrollLeft) < 0.5
        ? current
        : { ...current, left: scroller.scrollLeft },
    );
  }, [viewport.pixelsPerSecond]);

  const wheelZoomStateRef = useRef({
    onWheelZoom,
    onViewportChange,
    viewport,
    safeDurationUs,
    activeRate,
    playheadUs,
  });
  wheelZoomStateRef.current = {
    onWheelZoom,
    onViewportChange,
    viewport,
    safeDurationUs,
    activeRate,
    playheadUs,
  };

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
      const state = wheelZoomStateRef.current;
      if (state.onWheelZoom !== undefined) {
        state.onWheelZoom(factor, latestClientX);
        return;
      }
      const laneWidth = Math.max(0, scroller.clientWidth - TIMELINE_TRACK_GUTTER_WIDTH_PX);
      const bounds = computeTimelineZoomBounds({
        timelineDurationUs: state.safeDurationUs,
        laneViewportWidthPx: laneWidth,
        ...(state.activeRate ? { frameRate: state.activeRate } : {}),
        currentPixelsPerSecond: state.viewport.pixelsPerSecond,
      });
      const clamped = Math.min(
        bounds.maxPps,
        Math.max(bounds.minPps, state.viewport.pixelsPerSecond * factor),
      );
      if (laneWidth > 0 && Math.abs(clamped - state.viewport.pixelsPerSecond) > 1e-9) {
        const anchorLaneX = Math.max(
          0,
          Math.min(
            laneWidth,
            latestClientX - scroller.getBoundingClientRect().left - TIMELINE_TRACK_GUTTER_WIDTH_PX,
          ),
        );
        const scrollLeft = computeAnchoredZoomScrollLeft({
          currentScrollLeft: scroller.scrollLeft,
          currentPps: state.viewport.pixelsPerSecond,
          nextPps: clamped,
          laneViewportWidthPx: laneWidth,
          playheadUs: state.playheadUs,
          anchorLaneX,
        });
        pendingZoomScrollRef.current = { targetPps: clamped, scrollLeft };
        scrollLeftRef.current = scrollLeft;
        lastCommittedScrollBucketRef.current = scrollLeft;
        setVisiblePx((current) =>
          Math.abs(current.left - scrollLeft) < 0.5 ? current : { ...current, left: scrollLeft },
        );
      } else {
        pendingZoomScrollRef.current = null;
      }
      state.onViewportChange({ ...state.viewport, pixelsPerSecond: clamped });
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

  useEffect(() => {
    const root = scrollRef.current;
    if (root === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry === undefined) return;
      setVisiblePx({ left: root.scrollLeft, width: entry.contentRect.width });
      if (!autoFit) return;
      const lane = laneMeasureRef.current;
      const width = timelineContentWidthPx(entry.contentRect.width) || (lane?.clientWidth ?? 0);
      if (width > 0) {
        onViewportChange({
          ...viewport,
          pixelsPerSecond: fitPixelsPerSecond(safeDurationUs, width),
        });
      }
    });
    observer.observe(root);
    return () => observer.disconnect();
    // Intentionally depend on duration/autoFit; viewport is written, not read for equality.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fit writer
  }, [autoFit, safeDurationUs, onViewportChange]);

  const playheadLanePx = snapPixelToDeviceGrid(
    timeToPixel(playheadUs, { ...viewport, originUs: 0 }),
    dpr,
  );
  playheadLanePxRef.current = playheadLanePx;
  const playheadLeft = timelineOriginStyle(playheadLanePx);
  useLayoutEffect(() => {
    syncScrollImperativeDom(scrollRef.current?.scrollLeft ?? scrollLeftRef.current);
  }, [playheadLanePx, visiblePx.left]);

  return (
    <div
      className={['timeline-tracks', className].filter(Boolean).join(' ')}
      ref={scrollRef}
      data-overlay-scrollbar-inset-left={TIMELINE_TRACK_GUTTER_WIDTH_PX}
      style={{ '--timeline-scroll-left': `${scrollLeftRef.current}px` } as CSSProperties}
      onScroll={(event) => {
        const left = event.currentTarget.scrollLeft;
        const width = event.currentTarget.clientWidth;
        scrollLeftRef.current = left;
        event.currentTarget.style.setProperty('--timeline-scroll-left', `${left}px`);
        syncScrollImperativeDom(left);
        if (scrollSettleTimerRef.current !== undefined) {
          window.clearTimeout(scrollSettleTimerRef.current);
        }
        if (
          Math.abs(left - lastCommittedScrollBucketRef.current) >= SCROLL_VIRTUAL_BUCKET_PX ||
          width !== visiblePx.width
        ) {
          const bucket = Math.round(left / SCROLL_VIRTUAL_BUCKET_PX) * SCROLL_VIRTUAL_BUCKET_PX;
          lastCommittedScrollBucketRef.current = bucket;
          setVisiblePx({ left: bucket, width });
        }
        scrollSettleTimerRef.current = window.setTimeout(() => {
          scrollSettleTimerRef.current = undefined;
          const settled = scrollRef.current?.scrollLeft ?? scrollLeftRef.current;
          const settledWidth = scrollRef.current?.clientWidth ?? width;
          scrollLeftRef.current = settled;
          lastCommittedScrollBucketRef.current = settled;
          setVisiblePx((prev) =>
            Math.abs(prev.left - settled) < 0.5 && prev.width === settledWidth
              ? prev
              : { left: settled, width: settledWidth },
          );
        }, SCROLL_IDLE_SETTLE_MS);
      }}
      {...(onFilesDrop === undefined
        ? {}
        : {
            onDragOver: (event: React.DragEvent<HTMLDivElement>) => {
              if (!event.dataTransfer.types.includes('Files')) return;
              if ((event.target as HTMLElement).closest('.timeline-lane') !== null) return;
              // Below the tracks (or on the ruler or a header): the files go on a new track.
              event.preventDefault();
              event.dataTransfer.dropEffect = 'copy';
              setFileDropTarget('new');
            },
            onDragLeave: (event: React.DragEvent<HTMLDivElement>) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node))
                setFileDropTarget((current) => (current === 'new' ? undefined : current));
            },
            onDrop: (event: React.DragEvent<HTMLDivElement>) => {
              if (
                !event.dataTransfer.types.includes('Files') &&
                event.dataTransfer.files.length === 0
              )
                return;
              if ((event.target as HTMLElement).closest('.timeline-lane') !== null) return;
              event.preventDefault();
              setFileDropTarget(undefined);
              const rect =
                laneMeasureRef.current?.getBoundingClientRect() ??
                event.currentTarget.getBoundingClientRect();
              onFilesDrop(Array.from(event.dataTransfer.files), {
                timeUs: Math.max(
                  0,
                  pixelToTime(event.clientX - rect.left - 0, {
                    originUs: 0,
                    pixelsPerSecond: viewport.pixelsPerSecond,
                  }),
                ),
                newTrack: true,
              });
            },
          })}
    >
      <div className="timeline-scrub-row" style={{ minWidth: timelineMinWidthStyle(laneWidthPx) }}>
        <div className="timeline-scrub-gutter">
          <output className="timeline-timecode" aria-live="polite">
            {gutterIconSrc !== undefined ? (
              <span className="timeline-timecode-label">
                <span
                  className="png-mask-icon timeline-timecode-icon"
                  style={{
                    WebkitMaskImage: `url(${gutterIconSrc})`,
                    maskImage: `url(${gutterIconSrc})`,
                  }}
                  aria-hidden="true"
                />
                <span>{gutterLabel ?? formatTime(playheadUs)}</span>
              </span>
            ) : (
              (gutterLabel ?? formatTime(playheadUs))
            )}
          </output>
        </div>
        <TimelineRuler
          {...(activeRate ? { frameRate: activeRate } : {})}
          durationUs={safeDurationUs}
          playheadUs={playheadUs}
          viewport={{ ...viewport, originUs: 0 }}
          widthPx={laneWidthPx}
          ticks={rulerTicks}
          onSeek={onSeek}
        />
        <span
          ref={playheadScrubElRef}
          className="timeline-playhead timeline-playhead--scrub"
          style={{ left: playheadLeft }}
          aria-hidden="true"
        />
      </div>
      <div className="timeline-tracks-inner" ref={laneMeasureRef}>
        <TimelineTracksGrid gridRef={gridElRef} ticks={rulerTicks} widthPx={laneWidthPx} />
        <span
          ref={playheadElRef}
          className="timeline-playhead"
          style={{ left: playheadLeft }}
          aria-hidden="true"
        />
        {tracks.map((track, index) => (
          <div
            className={`timeline-track${track.advanced === true ? ' is-data' : ''}`}
            key={track.id}
            style={{ height: 62 }}
          >
            <div className="timeline-track-header">
              <TrackHeaderChrome
                header={track.header}
                fallbackLabel={track.label}
                controls={track.controls}
              />
            </div>
            <div
              className={`timeline-lane${fileDropTarget === track.id ? ' is-file-drop' : ''}`}
              style={{ minWidth: laneWidthPx }}
              {...(onFilesDrop === undefined || track.advanced === true
                ? {}
                : {
                    onDragOver: (event: React.DragEvent<HTMLDivElement>) => {
                      if (!event.dataTransfer.types.includes('Files')) return;
                      event.preventDefault();
                      event.stopPropagation();
                      event.dataTransfer.dropEffect =
                        track.controls?.locked === true ? 'none' : 'copy';
                      setFileDropTarget(track.id);
                    },
                    onDragLeave: (event: React.DragEvent<HTMLDivElement>) => {
                      if (!event.currentTarget.contains(event.relatedTarget as Node))
                        setFileDropTarget((current) =>
                          current === track.id ? undefined : current,
                        );
                    },
                    onDrop: (event: React.DragEvent<HTMLDivElement>) => {
                      if (
                        !event.dataTransfer.types.includes('Files') &&
                        event.dataTransfer.files.length === 0
                      )
                        return;
                      event.preventDefault();
                      event.stopPropagation();
                      setFileDropTarget(undefined);
                      if (track.controls?.locked === true) return;
                      const rect = event.currentTarget.getBoundingClientRect();
                      onFilesDrop(Array.from(event.dataTransfer.files), {
                        trackId: track.id,
                        timeUs: Math.max(
                          0,
                          pixelToTime(event.clientX - rect.left, {
                            originUs: 0,
                            pixelsPerSecond: viewport.pixelsPerSecond,
                          }),
                        ),
                        newTrack: false,
                      });
                    },
                  })}
            >
              {index === 0 &&
                markers.map((marker) => {
                  const selected = selectedMarkerId === marker.id;
                  return (
                    <div
                      key={marker.id}
                      className={selected ? 'timeline-marker is-selected' : 'timeline-marker'}
                      style={{
                        left: `${timeToPixel(marker.timeUs, { ...viewport, originUs: 0 })}px`,
                      }}
                    >
                      <button
                        type="button"
                        className="timeline-marker-hit"
                        aria-pressed={selected}
                        title={`${marker.label} — Delete to remove`}
                        aria-label={`${marker.label}. Delete to remove.`}
                        onClick={() => {
                          onSelectClips([]);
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
              {track.items.length === 0 ? (
                <span className="timeline-lane-empty">No data</span>
              ) : (
                track.items.map((item) => {
                  if (item.unplaced === true) {
                    const elementKind = elementKindForItem(item);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`timeline-clip timeline-clip--${elementKind} timeline-clip--lane-0 is-unplaced`}
                        data-element-kind={elementKind}
                        title={item.label}
                        onClick={() => {
                          if (item.startUs !== undefined) onSeek(item.startUs);
                        }}
                      >
                        <span className="timeline-clip-chrome">
                          <span className="timeline-clip-icon" aria-hidden="true">
                            <TimelineElementGlyph kind={elementKind} />
                          </span>
                          <span className="timeline-clip-label">{item.label}</span>
                        </span>
                      </button>
                    );
                  }
                  const selected = item.clipId !== undefined && selectedClipIds.has(item.clipId);
                  const hasTrailingTransition =
                    item.clipId !== undefined &&
                    transitions.some(
                      (transition) =>
                        transition.trackId === track.controls?.trackId &&
                        transition.leftClipId === item.clipId &&
                        track.items.some((other) => other.clipId === transition.rightClipId),
                    );
                  return (
                    <InspectClip
                      key={item.id}
                      item={item}
                      viewport={viewport}
                      selected={selected}
                      hasTrailingTransition={hasTrailingTransition}
                      onSelect={() => {
                        if (item.clipId !== undefined) onSelectClips([item.clipId]);
                      }}
                      onSeek={onSeek}
                      projectWaveform={
                        item.media && panelContext?.getProjectWaveformWitness?.(item.media.assetId)
                      }
                      {...(panelContext?.session?.timelineMediaCacheScope === undefined
                        ? {}
                        : { cacheScope: panelContext.session.timelineMediaCacheScope })}
                      {...(panelContext?.loadProjectAssetBlob === undefined
                        ? {}
                        : { loadAssetBlob: panelContext.loadProjectAssetBlob })}
                    />
                  );
                })
              )}
              {transitions
                .filter(
                  (transition) =>
                    transition.trackId === track.controls?.trackId &&
                    track.items.some((item) => item.clipId === transition.leftClipId) &&
                    track.items.some((item) => item.clipId === transition.rightClipId),
                )
                .map((transition) => {
                  const right = track.items.find((item) => item.clipId === transition.rightClipId);
                  if (right === undefined) return null;
                  return (
                    <TimelineTransitionJunction
                      key={transition.id}
                      transition={transition}
                      trackId={transition.trackId}
                      leftClipId={transition.leftClipId}
                      rightClipId={transition.rightClipId}
                      boundaryUs={right.startUs}
                      viewport={viewport}
                      onSeek={onSeek}
                    />
                  );
                })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
