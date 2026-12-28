import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import type { WaveformBucket } from '@joy-media/audio-core';
import type { VideoClip } from '@joy-media/project-schema';
import { useDevicePixelRatio } from './monitor/MonitorViewport.js';
import { WaveformPendingScheduler } from './waveform-pending-scheduler.js';
import {
  AudioIcon,
  AutoCaptionIcon,
  CubeIcon,
  EffectsUiIcon,
  FilmIcon,
  FilterIcon,
  ImageIcon,
  LayersIcon,
  SlidersIcon,
  TextTabIcon,
  WorkflowPathIcon,
} from './icons.js';
import type { TimelineElementPresentationKind } from './timeline-element-kind.js';
import {
  type CachedProjectWaveformSource,
  decodeTimelineFilmstripFrames,
  decodeTimelineWaveform,
  getCachedFilmstripFrames,
  getCachedWaveformPeaks,
  getWaveformSourceDurationUs,
  loadTimelineAssetBlob,
  peekCachedFilmstripFrames,
  peekCachedProjectWaveformSource,
  peekCachedWaveformPeaks,
  putCachedProjectWaveformSource,
  TimelineMediaCacheScope,
  timelineSourcePeakCount,
} from './timeline-media-cache.js';
import {
  scheduleAspectAwareFilmstripTiles,
  type ScheduledFilmstripTile,
  type TimelineElementMediaSource,
} from './timeline-media.js';
import {
  aggregateTimelineWaveform,
  MAX_TIMELINE_WAVEFORM_BARS,
  projectPackedTimelineWaveform,
} from './timeline-waveform.js';
import {
  requestWitnessedWaveform,
  waveformBlobMatches,
  type ProjectWaveformWitness,
} from './witnessed-waveform.js';
import { TimelineWaveformCanvas } from './TimelineWaveformCanvas.js';

const MAX_WITNESSED_FINE_BLOB_BYTES = 64 * 1024 * 1024;
const WAVEFORM_TILE_STEP_PX = 256;
const FILMSTRIP_TILE_STEP_PX = 128;
const ZOOM_ASYNC_DECODE_DEBOUNCE_MS = 90;

function resolveHorizontalScrollTarget(node: HTMLElement): {
  readonly timelineScroller: HTMLElement | null;
  readonly clipScroller: HTMLElement | null;
} {
  const timelineScroller = node.closest<HTMLElement>('.timeline-tracks');
  if (timelineScroller !== null) {
    return { timelineScroller, clipScroller: timelineScroller };
  }
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    const overflow = getComputedStyle(parent).overflowX;
    if (
      overflow === 'hidden' ||
      overflow === 'clip' ||
      overflow === 'auto' ||
      overflow === 'scroll'
    ) {
      return { timelineScroller: null, clipScroller: parent };
    }
  }
  return { timelineScroller: null, clipScroller: null };
}

const fineWaveformScheduler = new WaveformPendingScheduler<
  readonly (WaveformBucket | undefined)[] | undefined
>(2, 256);

function waveformBarCount(widthPx: number, pixelRatio: number): number {
  const gap = 1 / pixelRatio;
  return Math.max(
    1,
    Math.min(MAX_TIMELINE_WAVEFORM_BARS, Math.floor((widthPx + gap) / (2.5 + gap))),
  );
}

export function TimelineElementGlyph({ kind }: { readonly kind: TimelineElementPresentationKind }) {
  switch (kind) {
    case 'image':
      return <ImageIcon />;
    case 'text':
      return <TextTabIcon />;
    case 'caption':
      return <AutoCaptionIcon />;
    case 'motion':
      return <WorkflowPathIcon />;
    case 'effect':
      return <EffectsUiIcon />;
    case 'filter':
      return <FilterIcon />;
    case 'adjust':
      return <SlidersIcon />;
    case 'overlay':
      return <LayersIcon />;
    case 'scene3d':
      return <CubeIcon />;
    case 'audio':
      return <AudioIcon />;
    case 'video':
    default:
      return <FilmIcon />;
  }
}

export type FilmstripSourceDisplayStatus =
  'ready' | 'pending' | 'offline' | 'unsupported' | 'error';

export interface ResolvedFilmstripTileDisplay {
  readonly state: 'ready' | 'pending' | 'pending-fallback' | 'offline' | 'unsupported' | 'error';
  readonly frameUrl: string | undefined;
  readonly isFallback: boolean;
}

/**
 * Resolve one filmstrip tile's visual state truthfully (5B-08):
 * - Exact cached frame in the verified generation -> `'ready'`.
 * - Pending tile in the SAME verified generation -> nearest valid cached frame (`'pending-fallback'`)
 *   within `maxFallbackDeltaUs` (or `'pending'` if none), NEVER borrowing across invalid generations.
 * - Offline / unsupported / error -> NEVER invents a frame or borrows a stale image.
 */
export function resolveFilmstripTileFrame(
  sourceTimeUs: number,
  frames: ReadonlyMap<number, string> | undefined,
  options: {
    readonly sourceStatus?: FilmstripSourceDisplayStatus | undefined;
    readonly generationMatches?: boolean | undefined;
    readonly maxFallbackDeltaUs?: number | undefined;
  } = {},
): ResolvedFilmstripTileDisplay {
  const status = options.sourceStatus ?? 'ready';
  const generationMatches = options.generationMatches !== false;
  if (status === 'offline' || status === 'unsupported' || status === 'error') {
    return { state: status, frameUrl: undefined, isFallback: false };
  }
  if (!generationMatches || frames === undefined || frames.size === 0) {
    return { state: 'pending', frameUrl: undefined, isFallback: false };
  }
  const exact = frames.get(sourceTimeUs);
  if (exact !== undefined) {
    return { state: 'ready', frameUrl: exact, isFallback: false };
  }
  const maxDelta = options.maxFallbackDeltaUs ?? 2_000_000;
  let nearestUrl: string | undefined;
  let nearestDelta = Infinity;
  for (const [candidateTimeUs, url] of frames.entries()) {
    const delta = Math.abs(candidateTimeUs - sourceTimeUs);
    if (delta <= maxDelta && delta < nearestDelta) {
      nearestDelta = delta;
      nearestUrl = url;
    }
  }
  if (nearestUrl !== undefined) {
    return { state: 'pending-fallback', frameUrl: nearestUrl, isFallback: true };
  }
  return { state: 'pending', frameUrl: undefined, isFallback: false };
}

function Filmstrip({
  tiles,
  frames,
  hostRef,
  mediaBand,
  sourceStatus,
  generationMatches,
}: {
  readonly tiles: readonly ScheduledFilmstripTile[];
  readonly frames: ReadonlyMap<number, string> | undefined;
  readonly hostRef: RefObject<HTMLSpanElement | null>;
  readonly mediaBand: 'motion-filmstrip' | 'still-image';
  readonly sourceStatus?: FilmstripSourceDisplayStatus | undefined;
  readonly generationMatches: boolean;
}) {
  return (
    <span
      className={
        mediaBand === 'still-image'
          ? 'timeline-clip-filmstrip timeline-clip-still-band'
          : 'timeline-clip-filmstrip'
      }
      data-media-band={mediaBand}
      data-filmstrip-fit="cover"
      aria-hidden="true"
      ref={hostRef}
    >
      {tiles.map((tile) => {
        const { index, sourceTimeUs, leftPx, widthPx, ptsUs, cacheKey } = tile;
        const resolved = resolveFilmstripTileFrame(sourceTimeUs, frames, {
          sourceStatus,
          generationMatches,
        });
        const frame = resolved.frameUrl;
        return (
          <span
            key={cacheKey ?? index}
            className={`timeline-clip-cell${frame === undefined ? ' is-placeholder' : ' has-frame'}${resolved.isFallback ? ' is-nearest-fallback' : ''}`}
            data-tile-index={index}
            data-source-time-us={sourceTimeUs}
            data-tile-state={resolved.state}
            {...(ptsUs === undefined ? {} : { 'data-pts-us': ptsUs })}
            {...(cacheKey === undefined ? {} : { 'data-cache-key': cacheKey })}
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              left: leftPx ?? index * 28,
              ...(widthPx === undefined ? {} : { width: widthPx }),
              ...(frame === undefined
                ? {}
                : {
                    backgroundImage: `url("${frame}")`,
                    backgroundPosition: 'center',
                    backgroundSize: 'cover',
                    backgroundRepeat: 'no-repeat',
                  }),
            }}
          />
        );
      })}
    </span>
  );
}

function Waveform({
  widthPx,
  pixelsPerSecond,
  peaks,
  media,
  frozen,
  hostRef,
  isInView,
  cacheScope,
  assetKey,
  loadAssetBlob,
  projectWaveform,
  waveformRenderer = 'bars',
  compactRibbon = false,
  muted = false,
  sourceIdentity,
}: {
  readonly widthPx: number;
  readonly pixelsPerSecond: number;
  readonly peaks: readonly WaveformBucket[] | undefined;
  readonly media: TimelineElementMediaSource | undefined;
  readonly frozen: boolean;
  readonly hostRef: RefObject<HTMLSpanElement | null>;
  readonly isInView: boolean;
  readonly cacheScope: TimelineMediaCacheScope;
  readonly assetKey: string;
  readonly loadAssetBlob?:
    ((assetId: string, signal?: AbortSignal) => Promise<Blob | undefined>) | undefined;
  readonly projectWaveform?: ProjectWaveformWitness | undefined;
  readonly waveformRenderer?: 'canvas' | 'bars' | undefined;
  readonly compactRibbon?: boolean | undefined;
  readonly muted?: boolean | undefined;
  readonly sourceIdentity?: string | undefined;
}) {
  const pixelRatio = useDevicePixelRatio();
  const widthPxRef = useRef(widthPx);
  widthPxRef.current = widthPx;
  const measureRef = useRef<(() => void) | null>(null);
  const [visible, setVisible] = useState({ startPx: 0, endPx: widthPx });
  useEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    const { timelineScroller, clipScroller } = resolveHorizontalScrollTarget(node);
    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const currentWidthPx = widthPxRef.current;
      if (currentWidthPx <= 1024) {
        setVisible((previous) =>
          previous.startPx === 0 && previous.endPx === currentWidthPx
            ? previous
            : { startPx: 0, endPx: currentWidthPx },
        );
        return;
      }
      const rect = node.getBoundingClientRect();
      let left = 0;
      let right = currentWidthPx;
      if (rect.width > 0) {
        const bounds = clipScroller?.getBoundingClientRect();
        const visibleLeft = bounds ? Math.max(0, bounds.left) : 0;
        const visibleRight = bounds ? Math.min(window.innerWidth, bounds.right) : window.innerWidth;
        const scale = currentWidthPx / rect.width;
        if (waveformRenderer === 'canvas') {
          const rawLeft = (visibleLeft - rect.left) * scale;
          const rawRight = (visibleRight - rect.left) * scale;
          left = Math.max(
            0,
            Math.min(
              currentWidthPx,
              Math.floor((rawLeft - WAVEFORM_TILE_STEP_PX) / WAVEFORM_TILE_STEP_PX) *
                WAVEFORM_TILE_STEP_PX,
            ),
          );
          right = Math.max(
            left,
            Math.min(
              currentWidthPx,
              Math.ceil((rawRight + WAVEFORM_TILE_STEP_PX) / WAVEFORM_TILE_STEP_PX) *
                WAVEFORM_TILE_STEP_PX,
            ),
          );
        } else {
          left = Math.max(0, Math.min(currentWidthPx, (visibleLeft - rect.left) * scale - 100));
          right = Math.max(
            left,
            Math.min(currentWidthPx, (visibleRight - rect.left) * scale + 100),
          );
        }
      }
      setVisible((previous) =>
        previous.startPx === left && previous.endPx === right
          ? previous
          : { startPx: left, endPx: right },
      );
    };
    const scheduleMeasure = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(measure);
    };
    measureRef.current = measure;
    measure();
    if (timelineScroller !== null) {
      timelineScroller.addEventListener('scroll', scheduleMeasure, { passive: true });
    } else {
      window.addEventListener('scroll', measure, true);
    }
    window.addEventListener('resize', measure);
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    resize?.observe(node);
    return () => {
      measureRef.current = null;
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      if (timelineScroller !== null) {
        timelineScroller.removeEventListener('scroll', scheduleMeasure);
      } else {
        window.removeEventListener('scroll', measure, true);
      }
      window.removeEventListener('resize', measure);
      resize?.disconnect();
    };
  }, [hostRef, waveformRenderer]);
  useEffect(() => {
    measureRef.current?.();
  }, [widthPx]);
  const startPx = widthPx <= 1024 ? 0 : Math.max(0, Math.min(widthPx, visible.startPx));
  const endPx = widthPx <= 1024 ? widthPx : Math.max(startPx, Math.min(widthPx, visible.endPx));
  const count = Math.min(
    waveformBarCount(endPx - startPx, pixelRatio),
    media?.durationUs ?? MAX_TIMELINE_WAVEFORM_BARS,
  );
  const interval = useMemo(() => {
    if (!media || widthPx <= 0 || endPx <= startPx) return undefined;
    const startUs = Math.max(
      0,
      Math.min(media.durationUs - 1, Math.floor((media.durationUs * startPx) / widthPx)),
    );
    const endUs = Math.min(
      media.durationUs,
      Math.max(startUs + 1, Math.ceil((media.durationUs * endPx) / widthPx)),
    );
    return { startUs, endUs };
  }, [media, widthPx, startPx, endPx]);
  const clip = useMemo<VideoClip | undefined>(() => {
    if (
      !media ||
      media.timeRemap !== undefined ||
      media.mappingClip?.timeRemap !== undefined ||
      (media.mappingClip !== undefined && media.mappingClip.assetId !== media.assetId)
    )
      return undefined;
    return (
      media.mappingClip ?? {
        id: media.assetId,
        kind: 'video',
        assetId: media.assetId,
        startUs: 0,
        durationUs: media.durationUs,
        sourceInUs: media.sourceInUs,
        ...(media.playbackRate === undefined ? {} : { playbackRate: media.playbackRate }),
        ...(media.reversed === undefined ? {} : { reversed: media.reversed }),
      }
    );
  }, [media]);
  const projectId = projectWaveform?.source.projectId;
  const revision = projectWaveform?.source.revision;
  const hash = projectWaveform?.expectedHash;
  const bytes = projectWaveform?.expectedBytes;
  const assetId = media?.assetId;
  // Separate immutable raw source acquisition (keyed by project, asset, hash, bytes, generation)
  // from view-placement projection (curve, scroll interval, zoom count) so curve-only edits
  // invalidate view placement synchronously without discarding or re-decoding raw source data.
  const sourceKey = useMemo(() => {
    if (!assetId || !projectId || !revision || !hash || bytes === undefined) return undefined;
    return JSON.stringify([projectId, assetId, hash, bytes, assetKey]);
  }, [assetId, projectId, revision, hash, bytes, assetKey]);
  const revisionRef = useRef(revision);
  revisionRef.current = revision;
  const cachedProjectSource = useMemo(
    () => peekCachedProjectWaveformSource(cacheScope, assetId, sourceKey),
    [cacheScope, assetId, sourceKey],
  );
  const [loadedProjectSource, setProjectSource] = useState<CachedProjectWaveformSource | undefined>(
    () => cachedProjectSource,
  );
  const projectSource =
    loadedProjectSource?.sourceKey === sourceKey ? loadedProjectSource : cachedProjectSource;
  const hasProjectSource = sourceKey !== undefined && projectSource?.sourceKey === sourceKey;
  const [staleRetryTick, setStaleRetryTick] = useState(0);
  // When a clip moves across tracks (unmount/remount) while autosave advances the
  // project head revision, retry as soon as `revision` updates if peaks have not
  // loaded yet — without re-fetching once `projectSource` already matches `sourceKey`.
  const retryRevision = sourceKey !== undefined && !hasProjectSource ? revision : undefined;
  useEffect(() => {
    if (
      !sourceKey ||
      hasProjectSource ||
      !assetId ||
      !projectId ||
      !hash ||
      bytes === undefined ||
      !isInView ||
      frozen
    )
      return;
    const currentRevision = retryRevision ?? revisionRef.current;
    if (!currentRevision) return;
    const controller = new AbortController();
    const lifetime = cacheScope.assetSignal(assetId);
    const signal = AbortSignal.any([controller.signal, lifetime]);
    let staleTimer: ReturnType<typeof setTimeout> | undefined;
    const source = {
      kind: 'project',
      projectId,
      projectAssetId: assetId,
      revision: currentRevision,
    } as const;
    const live = () => !signal.aborted && cacheScope.assetKey(assetId) === assetKey;
    void (async () => {
      const result = await requestWitnessedWaveform(
        source,
        signal,
        hash,
        bytes,
        assetKey,
        lifetime,
      );
      if (!live()) return;
      if (result.kind === 'ready') {
        const identity = result.peaks.identity;
        const legacyBins = Math.min(
          identity.sampleCount,
          timelineSourcePeakCount(identity.sampleCount / identity.sampleRate),
        );
        const readySource: CachedProjectWaveformSource = {
          sourceKey,
          origin: 'packed',
          peaks: result.peaks,
          // Preserve fine reads at scales where the previous source preview needed them.
          bucketUs: Math.max(result.peaks.finestBucketUs, identity.durationUs / legacyBins),
          identity,
        };
        putCachedProjectWaveformSource(cacheScope, assetId, sourceKey, readySource);
        setProjectSource(readySource);
        return;
      }
      if (result.kind === 'stale' && staleRetryTick < 6) {
        staleTimer = setTimeout(() => {
          if (live()) setStaleRetryTick((tick) => tick + 1);
        }, 250);
        return;
      }
      // Preserve fail-closed semantics on 'stale', 'missing', 'invalid', and 'cancelled';
      // only fall back to hash+bytes-verified local decode when packed IPC is unsupported/unavailable/busy.
      if (
        (result.kind !== 'unsupported' &&
          result.kind !== 'unavailable' &&
          result.kind !== 'busy') ||
        !loadAssetBlob
      )
        return;
      const decoded = await getCachedWaveformPeaks(
        cacheScope,
        assetId,
        async (decodeSignal) => {
          const blob = await loadTimelineAssetBlob(
            cacheScope,
            assetId,
            loadAssetBlob,
            decodeSignal,
          );
          if (!blob || !(await waveformBlobMatches(blob, hash, decodeSignal, bytes)))
            return undefined;
          return decodeTimelineWaveform(blob, decodeSignal);
        },
        signal,
        JSON.stringify([projectId, hash, bytes]),
      );
      if (!live() || !decoded) return;
      const durationUs = getWaveformSourceDurationUs(decoded);
      if (durationUs) {
        const decodedSource: CachedProjectWaveformSource = {
          sourceKey,
          origin: 'decoded',
          decoded,
          durationUs,
          bucketUs: durationUs / decoded.length,
        };
        putCachedProjectWaveformSource(cacheScope, assetId, sourceKey, decodedSource);
        setProjectSource(decodedSource);
      }
    })().catch(() => undefined);
    return () => {
      if (staleTimer !== undefined) clearTimeout(staleTimer);
      controller.abort();
    };
  }, [
    sourceKey,
    hasProjectSource,
    retryRevision,
    staleRetryTick,
    assetId,
    projectId,
    hash,
    bytes,
    assetKey,
    isInView,
    frozen,
    cacheScope,
    loadAssetBlob,
  ]);

  const projected = useMemo(() => {
    if (!media || !interval || !sourceKey || projectSource?.sourceKey !== sourceKey)
      return undefined;
    if (projectSource.origin === 'packed') {
      const bars = projectPackedTimelineWaveform(projectSource.peaks, media, count, interval);
      return bars
        ? {
            origin: 'packed' as const,
            bars,
            bucketUs: projectSource.bucketUs,
            identity: projectSource.identity,
          }
        : undefined;
    }
    const bars = aggregateTimelineWaveform(
      projectSource.decoded,
      projectSource.durationUs,
      media,
      count,
      interval,
    );
    return bars
      ? {
          origin: 'decoded' as const,
          bars,
          bucketUs: projectSource.bucketUs,
          identity: undefined,
        }
      : undefined;
  }, [media, interval, count, sourceKey, projectSource]);
  const fineKey = useMemo(() => {
    if (
      !clip ||
      !interval ||
      (!peaks && !projected) ||
      !isInView ||
      !loadAssetBlob ||
      frozen ||
      clip.speedCurve ||
      (bytes !== undefined && bytes > MAX_WITNESSED_FINE_BLOB_BYTES) ||
      interval.endUs - interval.startUs > 30_000_000 ||
      (interval.endUs - interval.startUs) * (clip.playbackRate ?? 1) > 30_000_000
    )
      return undefined;
    const bucketUs =
      projected?.bucketUs ?? (peaks && (getWaveformSourceDurationUs(peaks) ?? 0) / peaks.length);
    if (
      !bucketUs ||
      bucketUs <= ((interval.endUs - interval.startUs) * (clip.playbackRate ?? 1)) / count
    )
      return undefined;
    return JSON.stringify([assetKey, projectId, revision, hash, bytes, clip, interval, count]);
  }, [
    assetKey,
    projectId,
    revision,
    hash,
    bytes,
    clip,
    interval,
    count,
    peaks,
    projected,
    isInView,
    loadAssetBlob,
    frozen,
  ]);
  const verifiedClock = projected?.identity;
  const [fine, setFine] = useState<{
    key: string;
    bars: readonly (WaveformBucket | undefined)[];
  }>();
  const prevFinePpsRef = useRef(pixelsPerSecond);
  useEffect(() => {
    const ppsChanged = prevFinePpsRef.current !== pixelsPerSecond;
    prevFinePpsRef.current = pixelsPerSecond;
    if (!fineKey || !clip || !interval || !loadAssetBlob) return;
    let current = true;
    let release: (() => void) | undefined;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    const sourceSignal = cacheScope.assetSignal(clip.assetId);
    const cancel = () => {
      current = false;
      if (debounceTimer !== undefined) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
      release?.();
    };
    sourceSignal.addEventListener('abort', cancel, { once: true });
    const dispatchAcquire = () => {
      debounceTimer = undefined;
      if (!current || sourceSignal.aborted) return;
      try {
        release = fineWaveformScheduler.acquire(
          fineKey,
          assetKey,
          true,
          async (signal) => {
            const blob = await loadTimelineAssetBlob(
              cacheScope,
              clip.assetId,
              loadAssetBlob,
              signal,
            );
            if (!blob || signal.aborted || cacheScope.assetKey(clip.assetId) !== assetKey)
              return undefined;
            if (hash && !(await waveformBlobMatches(blob, hash, signal, bytes))) return undefined;
            const { decodeTimelineFineWaveform } = await import('./timeline-fine-waveform.js');
            if (signal.aborted || cacheScope.assetKey(clip.assetId) !== assetKey) return undefined;
            return decodeTimelineFineWaveform(blob, clip, interval, count, signal, verifiedClock);
          },
          (result) => {
            if (current && result && cacheScope.assetKey(clip.assetId) === assetKey)
              setFine({ key: fineKey, bars: result });
          },
          () => {},
        );
      } catch {
        /* Queue saturation leaves the coarse waveform visible. */
      }
    };
    if (ppsChanged) {
      debounceTimer = setTimeout(dispatchAcquire, ZOOM_ASYNC_DECODE_DEBOUNCE_MS);
    } else {
      dispatchAcquire();
    }
    if (sourceSignal.aborted) cancel();
    return () => {
      sourceSignal.removeEventListener('abort', cancel);
      cancel();
    };
  }, [
    fineKey,
    clip,
    interval,
    count,
    cacheScope,
    assetKey,
    loadAssetBlob,
    hash,
    bytes,
    verifiedClock,
    pixelsPerSecond,
  ]);
  const bars = useMemo(() => {
    if (fineKey && fine?.key === fineKey) return fine.bars;
    if (frozen) return Array<WaveformBucket>(count).fill({ min: 0, max: 0 });
    if (projected) return projected.bars;
    if (peaks === undefined || peaks.length === 0) return undefined;
    const sourceDurationUs = getWaveformSourceDurationUs(peaks);
    return aggregateTimelineWaveform(peaks, sourceDurationUs, media, count, interval);
  }, [count, frozen, media, peaks, interval, fineKey, fine, projected]);

  if (bars === undefined) {
    return (
      <span className="timeline-clip-waveform is-placeholder" aria-hidden="true" ref={hostRef} />
    );
  }

  return (
    <span
      className="timeline-clip-waveform"
      aria-hidden="true"
      ref={hostRef}
      data-waveform-origin={
        frozen
          ? undefined
          : fineKey && fine?.key === fineKey
            ? 'fine'
            : (projected?.origin ?? 'decoded')
      }
    >
      {waveformRenderer === 'canvas' ? (
        <TimelineWaveformCanvas
          buckets={bars}
          clipWidthPx={widthPx}
          visibleStartPx={startPx}
          visibleEndPx={endPx}
          dpr={pixelRatio}
          sourceIdentity={sourceIdentity ?? `${media?.assetId ?? 'unknown'}:${assetKey}`}
          muted={muted}
          compactRibbon={compactRibbon}
        />
      ) : (
        <span
          className="timeline-clip-waveform-window"
          style={{
            gap: `${1 / pixelRatio}px`,
            left: `${widthPx > 0 ? (startPx / widthPx) * 100 : 0}%`,
            width: `${widthPx > 0 ? ((endPx - startPx) / widthPx) * 100 : 0}%`,
          }}
        >
          {bars.map((peak, index) => {
            if (peak === undefined) {
              return <span key={index} className="timeline-clip-wave-bar" style={{ height: 0 }} />;
            }
            const level = Math.max(Math.abs(peak.min), Math.abs(peak.max));
            return (
              <span
                key={index}
                className="timeline-clip-wave-bar"
                style={{ height: `${Math.min(100, level * 100)}%`, minHeight: level > 0 ? 1 : 0 }}
              />
            );
          })}
        </span>
      )}
    </span>
  );
}

/** Shared clip interior used by Classic Timeline and Dual Lens Time View. */
export const TimelineElementMedia = memo(function TimelineElementMedia({
  kind,
  widthPx,
  pixelsPerSecond,
  media,
  loadAssetBlob,
  cacheScope,
  projectWaveform,
  waveformRenderer,
  compactRibbon,
  muted,
  sourceIdentity,
}: {
  readonly kind: TimelineElementPresentationKind;
  readonly widthPx: number;
  readonly pixelsPerSecond: number;
  readonly media?: TimelineElementMediaSource;
  readonly loadAssetBlob?: (assetId: string, signal?: AbortSignal) => Promise<Blob | undefined>;
  readonly projectWaveform?: ProjectWaveformWitness | undefined;
  readonly cacheScope?: TimelineMediaCacheScope;
  readonly waveformRenderer?: 'canvas' | 'bars' | undefined;
  readonly compactRibbon?: boolean | undefined;
  readonly muted?: boolean | undefined;
  readonly sourceIdentity?: string | undefined;
}) {
  const mediaRef = useRef<HTMLSpanElement>(null);
  const showsFilmstrip = kind === 'image' || kind === 'video' || kind === 'overlay';
  const [localCacheScope] = useState(() => new TimelineMediaCacheScope());
  const mediaCacheScope = cacheScope ?? localCacheScope;
  const [isInView, setIsInView] = useState(() => typeof IntersectionObserver === 'undefined');
  const [frameState, setFrameState] = useState<
    | {
        readonly scope: TimelineMediaCacheScope;
        readonly assetId: string;
        readonly assetKey: string;
        readonly frames: ReadonlyMap<number, string>;
      }
    | undefined
  >(undefined);
  const [waveformState, setWaveformState] = useState<
    | {
        readonly scope: TimelineMediaCacheScope;
        readonly assetId: string;
        readonly assetKey: string;
        readonly peaks: readonly WaveformBucket[];
      }
    | undefined
  >(undefined);
  const [borderPx, setBorderPx] = useState(1);
  const [filmstripViewport, setFilmstripViewport] = useState({
    start: 0,
    end: 768,
  });
  const filmstripTiles = useMemo(
    () =>
      media === undefined || !showsFilmstrip
        ? []
        : scheduleAspectAwareFilmstripTiles(
            { ...media, pixelsPerSecond },
            widthPx,
            filmstripViewport.start,
            filmstripViewport.end,
            borderPx,
          ),
    [media, pixelsPerSecond, widthPx, filmstripViewport, borderPx, showsFilmstrip],
  );
  const frameTimesUs = useMemo(
    () => filmstripTiles.map((tile) => tile.sourceTimeUs),
    [filmstripTiles],
  );
  const assetId = media?.assetId;
  const assetKey = useSyncExternalStore(
    mediaCacheScope.subscribe,
    () => (assetId === undefined ? '' : mediaCacheScope.assetKey(assetId)),
    () => (assetId === undefined ? '' : mediaCacheScope.assetKey(assetId)),
  );

  useEffect(() => {
    const host = mediaRef.current;
    if (host === null || assetId === undefined || typeof IntersectionObserver === 'undefined')
      return;
    // Chromium snaps a 1px border to physical pixels (0.571 CSS px at 175%).
    // Read it before requesting frames and on display-scale changes.
    const clip = showsFilmstrip ? host.closest('.timeline-clip') : null;
    const measureBorder = () => {
      if (!clip) return;
      const border = parseFloat(getComputedStyle(clip).borderLeftWidth);
      if (Number.isFinite(border)) setBorderPx(border);
    };
    const resize =
      clip && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measureBorder) : undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((entry) => entry.isIntersecting);
        if (visible && clip) {
          measureBorder();
          resize?.observe(clip);
        } else resize?.disconnect();
        setIsInView(visible);
      },
      { rootMargin: '0px' },
    );
    observer.observe(host);
    return () => {
      observer.disconnect();
      resize?.disconnect();
    };
  }, [assetId, kind, showsFilmstrip]);

  useEffect(() => {
    const node = mediaRef.current;
    if (!node || !showsFilmstrip || !isInView) return;
    const { timelineScroller, clipScroller } = resolveHorizontalScrollTarget(node);
    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0) return;
      const bounds = clipScroller?.getBoundingClientRect();
      const left = bounds ? Math.max(0, bounds.left) : 0;
      const right = bounds ? Math.min(window.innerWidth, bounds.right) : window.innerWidth;
      const rawStart = Math.max(0, left - rect.left);
      const rawEnd = Math.min(rect.width, Math.max(rawStart, right - rect.left));
      const start =
        rect.width <= 768
          ? 0
          : Math.max(
              0,
              Math.floor((rawStart - FILMSTRIP_TILE_STEP_PX) / FILMSTRIP_TILE_STEP_PX) *
                FILMSTRIP_TILE_STEP_PX,
            );
      const end =
        rect.width <= 768
          ? 768
          : Math.min(
              rect.width,
              Math.ceil((rawEnd + FILMSTRIP_TILE_STEP_PX) / FILMSTRIP_TILE_STEP_PX) *
                FILMSTRIP_TILE_STEP_PX,
            );
      setFilmstripViewport((previous) =>
        previous.start === start && previous.end === end ? previous : { start, end },
      );
    };
    const scheduleMeasure = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(measure);
    };
    measure();
    if (timelineScroller !== null) {
      timelineScroller.addEventListener('scroll', scheduleMeasure, { passive: true });
    } else {
      window.addEventListener('scroll', measure, true);
    }
    window.addEventListener('resize', measure);
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    resize?.observe(node);
    return () => {
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      if (timelineScroller !== null) {
        timelineScroller.removeEventListener('scroll', scheduleMeasure);
      } else {
        window.removeEventListener('scroll', measure, true);
      }
      window.removeEventListener('resize', measure);
      resize?.disconnect();
    };
  }, [showsFilmstrip, isInView]);

  const prevFilmstripPpsRef = useRef(pixelsPerSecond);
  useEffect(() => {
    const ppsChanged = prevFilmstripPpsRef.current !== pixelsPerSecond;
    prevFilmstripPpsRef.current = pixelsPerSecond;
    if (
      !isInView ||
      assetId === undefined ||
      loadAssetBlob === undefined ||
      frameTimesUs.length === 0
    )
      return;
    const immediateCached = peekCachedFilmstripFrames(mediaCacheScope, assetId, frameTimesUs);
    if (immediateCached !== undefined && immediateCached.size === frameTimesUs.length) {
      setFrameState((prev) =>
        prev?.scope === mediaCacheScope &&
        prev.assetId === assetId &&
        prev.assetKey === assetKey &&
        prev.frames.size === immediateCached.size &&
        frameTimesUs.every((t) => prev.frames.get(t) === immediateCached.get(t))
          ? prev
          : { scope: mediaCacheScope, assetId, assetKey, frames: immediateCached },
      );
      return;
    }
    let current = true;
    const controller = new AbortController();
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    const startDecode = () => {
      debounceTimer = undefined;
      if (!current || controller.signal.aborted) return;
      void loadTimelineAssetBlob(mediaCacheScope, assetId, loadAssetBlob, controller.signal)
        .then((blob) =>
          blob === undefined ||
          controller.signal.aborted ||
          mediaCacheScope.assetKey(assetId) !== assetKey
            ? new Map<number, string>()
            : getCachedFilmstripFrames(
                mediaCacheScope,
                assetId,
                frameTimesUs,
                (missingTimes, signal) =>
                  decodeTimelineFilmstripFrames(blob, missingTimes, signal, cacheScope?.lifetime),
                controller.signal,
              ),
        )
        .then((frames) => {
          if (current && mediaCacheScope.assetKey(assetId) === assetKey)
            setFrameState({ scope: mediaCacheScope, assetId, assetKey, frames });
        });
    };
    if (ppsChanged) {
      debounceTimer = setTimeout(startDecode, ZOOM_ASYNC_DECODE_DEBOUNCE_MS);
    } else {
      startDecode();
    }
    return () => {
      current = false;
      if (debounceTimer !== undefined) clearTimeout(debounceTimer);
      controller.abort();
    };
  }, [
    assetId,
    assetKey,
    cacheScope,
    frameTimesUs,
    isInView,
    loadAssetBlob,
    mediaCacheScope,
    pixelsPerSecond,
  ]);

  const frozenAudio =
    kind === 'audio' && media?.timeRemap === undefined && media?.playbackRate === 0;
  useEffect(() => {
    if (
      !isInView ||
      assetId === undefined ||
      loadAssetBlob === undefined ||
      kind !== 'audio' ||
      projectWaveform !== undefined ||
      frozenAudio
    )
      return;
    let current = true;
    const controller = new AbortController();
    void loadTimelineAssetBlob(mediaCacheScope, assetId, loadAssetBlob, controller.signal)
      .then((blob) =>
        blob === undefined ||
        controller.signal.aborted ||
        mediaCacheScope.assetKey(assetId) !== assetKey
          ? undefined
          : getCachedWaveformPeaks(
              mediaCacheScope,
              assetId,
              (signal) => decodeTimelineWaveform(blob, signal),
              controller.signal,
            ),
      )
      .then((peaks) => {
        if (current && peaks !== undefined && mediaCacheScope.assetKey(assetId) === assetKey)
          setWaveformState({ scope: mediaCacheScope, assetId, assetKey, peaks });
      });
    return () => {
      current = false;
      controller.abort();
    };
  }, [
    assetId,
    assetKey,
    frozenAudio,
    isInView,
    kind,
    loadAssetBlob,
    mediaCacheScope,
    projectWaveform,
  ]);

  const cachedPeaks = useMemo(
    () =>
      kind === 'audio' && projectWaveform === undefined
        ? peekCachedWaveformPeaks(mediaCacheScope, assetId)
        : undefined,
    [kind, projectWaveform, mediaCacheScope, assetId],
  );
  const cachedFrames = useMemo(
    () =>
      showsFilmstrip
        ? peekCachedFilmstripFrames(mediaCacheScope, assetId, frameTimesUs)
        : undefined,
    [showsFilmstrip, mediaCacheScope, assetId, frameTimesUs],
  );

  if (kind === 'audio') {
    return (
      <Waveform
        widthPx={widthPx}
        pixelsPerSecond={pixelsPerSecond}
        media={media}
        frozen={frozenAudio}
        peaks={
          projectWaveform === undefined
            ? waveformState !== undefined &&
              waveformState.scope === mediaCacheScope &&
              waveformState.assetId === assetId &&
              waveformState.assetKey === assetKey
              ? waveformState.peaks
              : cachedPeaks
            : undefined
        }
        hostRef={mediaRef}
        isInView={isInView}
        cacheScope={mediaCacheScope}
        assetKey={assetKey}
        loadAssetBlob={loadAssetBlob}
        projectWaveform={projectWaveform}
        waveformRenderer={waveformRenderer}
        compactRibbon={compactRibbon}
        muted={muted}
        sourceIdentity={sourceIdentity}
      />
    );
  }
  if (showsFilmstrip) {
    const stateMatches =
      frameState !== undefined &&
      frameState.scope === mediaCacheScope &&
      frameState.assetId === assetId &&
      frameState.assetKey === assetKey;
    const resolvedFrames = stateMatches ? frameState.frames : cachedFrames;
    const generationMatches = stateMatches || resolvedFrames !== undefined;
    return (
      <Filmstrip
        tiles={filmstripTiles}
        frames={resolvedFrames}
        hostRef={mediaRef}
        mediaBand={kind === 'image' ? 'still-image' : 'motion-filmstrip'}
        sourceStatus={
          loadAssetBlob === undefined ? 'offline' : generationMatches ? 'ready' : 'pending'
        }
        generationMatches={generationMatches}
      />
    );
  }
  return <span className="timeline-clip-kind-surface" aria-hidden="true" />;
});
