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
  decodeTimelineFilmstripFrames,
  decodeTimelineWaveform,
  getCachedFilmstripFrames,
  getCachedWaveformPeaks,
  getWaveformSourceDurationUs,
  loadTimelineAssetBlob,
  TimelineMediaCacheScope,
} from './timeline-media-cache.js';
import {
  scheduleFilmstripFrameTimes,
  visibleFilmstripTiles,
  type TimelineElementMediaSource,
} from './timeline-media.js';
import { aggregateTimelineWaveform, MAX_TIMELINE_WAVEFORM_BARS } from './timeline-waveform.js';

const fineWaveformScheduler = new WaveformPendingScheduler<
  readonly (WaveformBucket | undefined)[] | undefined
>(2, 256);

function waveformBarCount(widthPx: number): number {
  return Math.max(8, Math.min(MAX_TIMELINE_WAVEFORM_BARS, Math.round(widthPx / 1.5)));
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

function Filmstrip({
  count,
  frameTimesUs,
  frames,
  hostRef,
}: {
  readonly count: number;
  readonly frameTimesUs: readonly number[];
  readonly frames: ReadonlyMap<number, string> | undefined;
  readonly hostRef: RefObject<HTMLSpanElement | null>;
}) {
  return (
    <span className="timeline-clip-filmstrip" aria-hidden="true" ref={hostRef}>
      {Array.from({ length: count }, (_, index) => {
        const sourceTimeUs = frameTimesUs[index];
        const frame = sourceTimeUs === undefined ? undefined : frames?.get(sourceTimeUs);
        return (
          <span
            key={index}
            className={`timeline-clip-cell${frame === undefined ? ' is-placeholder' : ' has-frame'}`}
            data-source-time-us={sourceTimeUs}
            style={
              frame === undefined
                ? undefined
                : { backgroundImage: `url("${frame}")`, backgroundPosition: 'center' }
            }
          />
        );
      })}
    </span>
  );
}

function Waveform({
  widthPx,
  peaks,
  media,
  frozen,
  hostRef,
  isInView,
  cacheScope,
  assetKey,
  loadAssetBlob,
}: {
  readonly widthPx: number;
  readonly peaks: readonly WaveformBucket[] | undefined;
  readonly media: TimelineElementMediaSource | undefined;
  readonly frozen: boolean;
  readonly hostRef: RefObject<HTMLSpanElement | null>;
  readonly isInView: boolean;
  readonly cacheScope: TimelineMediaCacheScope;
  readonly assetKey: string;
  readonly loadAssetBlob?: ((assetId: string) => Promise<Blob | undefined>) | undefined;
}) {
  const [visible, setVisible] = useState({ startPx: 0, endPx: widthPx });
  useEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    if (widthPx <= 1024) {
      setVisible((previous) =>
        previous.startPx === 0 && previous.endPx === widthPx
          ? previous
          : { startPx: 0, endPx: widthPx },
      );
      return;
    }
    const measure = () => {
      const rect = node.getBoundingClientRect();
      let left = 0;
      let right = widthPx;
      if (widthPx > 1024 && rect.width > 0) {
        let visibleLeft = 0;
        let visibleRight = window.innerWidth;
        for (let parent = node.parentElement; parent; parent = parent.parentElement) {
          const overflow = getComputedStyle(parent).overflowX;
          if (
            overflow === 'hidden' ||
            overflow === 'clip' ||
            overflow === 'auto' ||
            overflow === 'scroll'
          ) {
            const bounds = parent.getBoundingClientRect();
            visibleLeft = Math.max(visibleLeft, bounds.left);
            visibleRight = Math.min(visibleRight, bounds.right);
          }
        }
        const scale = widthPx / rect.width;
        left = Math.max(0, Math.min(widthPx, (visibleLeft - rect.left) * scale - 100));
        right = Math.max(left, Math.min(widthPx, (visibleRight - rect.left) * scale + 100));
      }
      setVisible((previous) =>
        previous.startPx === left && previous.endPx === right
          ? previous
          : { startPx: left, endPx: right },
      );
    };
    measure();
    window.addEventListener('scroll', measure, true);
    window.addEventListener('resize', measure);
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    resize?.observe(node);
    return () => {
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', measure);
      resize?.disconnect();
    };
  }, [hostRef, widthPx]);
  const startPx = Math.max(0, Math.min(widthPx, visible.startPx));
  const endPx = Math.max(startPx, Math.min(widthPx, visible.endPx));
  const count = Math.min(
    waveformBarCount(endPx - startPx),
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
  const fineKey = useMemo(() => {
    if (
      !clip ||
      !interval ||
      !peaks ||
      !isInView ||
      !loadAssetBlob ||
      frozen ||
      clip.speedCurve ||
      interval.endUs - interval.startUs > 30_000_000 ||
      (interval.endUs - interval.startUs) * (clip.playbackRate ?? 1) > 30_000_000
    )
      return undefined;
    const duration = getWaveformSourceDurationUs(peaks);
    if (
      !duration ||
      duration / peaks.length <=
        ((interval.endUs - interval.startUs) * (clip.playbackRate ?? 1)) / count
    )
      return undefined;
    return JSON.stringify([assetKey, clip, interval, count]);
  }, [assetKey, clip, interval, count, peaks, isInView, loadAssetBlob, frozen]);
  const [fine, setFine] = useState<{
    key: string;
    bars: readonly (WaveformBucket | undefined)[];
  }>();
  useEffect(() => {
    if (!fineKey || !clip || !interval || !loadAssetBlob) return;
    let current = true;
    let release: (() => void) | undefined;
    const sourceSignal = cacheScope.assetSignal(clip.assetId);
    const cancel = () => {
      current = false;
      release?.();
    };
    sourceSignal.addEventListener('abort', cancel, { once: true });
    try {
      release = fineWaveformScheduler.acquire(
        fineKey,
        assetKey,
        true,
        async (signal) => {
          const blob = await loadTimelineAssetBlob(cacheScope, clip.assetId, loadAssetBlob, signal);
          if (!blob || signal.aborted || cacheScope.assetKey(clip.assetId) !== assetKey)
            return undefined;
          const { decodeTimelineFineWaveform } = await import('./timeline-fine-waveform.js');
          if (signal.aborted || cacheScope.assetKey(clip.assetId) !== assetKey) return undefined;
          return decodeTimelineFineWaveform(blob, clip, interval, count, signal);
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
    if (sourceSignal.aborted) cancel();
    return () => {
      sourceSignal.removeEventListener('abort', cancel);
      cancel();
    };
  }, [fineKey, clip, interval, count, cacheScope, assetKey, loadAssetBlob]);
  const bars = useMemo(() => {
    if (fineKey && fine?.key === fineKey) return fine.bars;
    if (frozen) return Array<WaveformBucket>(count).fill({ min: 0, max: 0 });
    if (peaks === undefined || peaks.length === 0) return undefined;
    const sourceDurationUs = getWaveformSourceDurationUs(peaks);
    return aggregateTimelineWaveform(peaks, sourceDurationUs, media, count, interval);
  }, [count, frozen, media, peaks, interval, fineKey, fine]);

  if (bars === undefined) {
    return (
      <span className="timeline-clip-waveform is-placeholder" aria-hidden="true" ref={hostRef} />
    );
  }

  return (
    <span className="timeline-clip-waveform" aria-hidden="true" ref={hostRef}>
      <span
        className="timeline-clip-waveform-window"
        style={{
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
}: {
  readonly kind: TimelineElementPresentationKind;
  readonly widthPx: number;
  readonly pixelsPerSecond: number;
  readonly media?: TimelineElementMediaSource;
  readonly loadAssetBlob?: (assetId: string) => Promise<Blob | undefined>;
  readonly cacheScope?: TimelineMediaCacheScope;
}) {
  const mediaRef = useRef<HTMLSpanElement>(null);
  const showsFilmstrip = kind === 'image' || kind === 'video' || kind === 'overlay';
  const [localCacheScope] = useState(() => new TimelineMediaCacheScope());
  const mediaCacheScope = cacheScope ?? localCacheScope;
  const [isInView, setIsInView] = useState(false);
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
  const tileCount = showsFilmstrip ? visibleFilmstripTiles(widthPx, borderPx) : 0;
  const frameTimesUs = useMemo(
    () =>
      media === undefined || tileCount === 0
        ? []
        : scheduleFilmstripFrameTimes({ ...media, pixelsPerSecond }, tileCount, borderPx),
    [media, pixelsPerSecond, tileCount, borderPx],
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
    if (
      !isInView ||
      assetId === undefined ||
      loadAssetBlob === undefined ||
      frameTimesUs.length === 0
    )
      return;
    let current = true;
    const controller = new AbortController();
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
    return () => {
      current = false;
      controller.abort();
    };
  }, [assetId, assetKey, cacheScope, frameTimesUs, isInView, loadAssetBlob, mediaCacheScope]);

  const frozenAudio =
    kind === 'audio' && media?.timeRemap === undefined && media?.playbackRate === 0;
  useEffect(() => {
    if (
      !isInView ||
      assetId === undefined ||
      loadAssetBlob === undefined ||
      kind !== 'audio' ||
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
  }, [assetId, assetKey, frozenAudio, isInView, kind, loadAssetBlob, mediaCacheScope]);

  if (kind === 'audio') {
    return (
      <Waveform
        widthPx={widthPx}
        media={media}
        frozen={frozenAudio}
        peaks={
          waveformState !== undefined &&
          waveformState.scope === mediaCacheScope &&
          waveformState.assetId === assetId &&
          waveformState.assetKey === assetKey
            ? waveformState.peaks
            : undefined
        }
        hostRef={mediaRef}
        isInView={isInView}
        cacheScope={mediaCacheScope}
        assetKey={assetKey}
        loadAssetBlob={loadAssetBlob}
      />
    );
  }
  if (showsFilmstrip) {
    return (
      <Filmstrip
        count={tileCount}
        frameTimesUs={frameTimesUs}
        frames={
          frameState !== undefined &&
          frameState.scope === mediaCacheScope &&
          frameState.assetId === assetId &&
          frameState.assetKey === assetKey
            ? frameState.frames
            : undefined
        }
        hostRef={mediaRef}
      />
    );
  }
  return <span className="timeline-clip-kind-surface" aria-hidden="true" />;
});
