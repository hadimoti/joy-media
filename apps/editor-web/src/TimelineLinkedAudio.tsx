import type { ProjectWaveformWitness } from './witnessed-waveform.js';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { timeToPixel, type TimelineViewport } from '@joy-media/timeline-engine';
import { TimelineElementMedia } from './TimelineElementVisual.js';
import { linkedAudioStrips, stackLinkedAudioStrips } from './timeline-linked-audio.js';
import { linkedStripMedia, type LinkedAudioLaneInputs } from './timeline-linked-audio-source.js';
import {
  decodeTimelineWaveform,
  getCachedWaveformPeaks,
  loadTimelineAssetBlob,
  TimelineMediaCacheScope,
} from './timeline-media-cache.js';

/**
 * Which assets carry an audio stream, found with the same bounded waveform decode
 * that real audio clips use (so the work is shared, never repeated). An asset
 * whose file cannot be loaded stays unknown and draws nothing; an asset with no
 * decodable audio stream is recorded as silent and draws nothing.
 *
 * Assets are probed one at a time so a project with many videos never starts
 * many decodes at once.
 */
export function useAssetsWithAudio(
  assetIds: readonly string[],
  loadAssetBlob: ((assetId: string) => Promise<Blob | undefined>) | undefined,
  cacheScope: TimelineMediaCacheScope,
): ReadonlyMap<string, boolean> {
  const [state, setState] = useState<{
    readonly scope: TimelineMediaCacheScope;
    readonly known: ReadonlyMap<string, { readonly key: string; readonly hasAudio: boolean }>;
  }>(() => ({ scope: cacheScope, known: new Map() }));
  const idsKey = useMemo(() => [...new Set(assetIds)].sort().join('\n'), [assetIds]);
  const readVersions = () =>
    JSON.stringify(
      idsKey === '' ? [] : idsKey.split('\n').map((id) => [id, cacheScope.assetKey(id)]),
    );
  const versionKey = useSyncExternalStore(cacheScope.subscribe, readVersions, readVersions);

  useEffect(() => {
    if (loadAssetBlob === undefined || idsKey === '') return;
    let current = true;
    const controller = new AbortController();
    void (async () => {
      for (const assetId of idsKey.split('\n')) {
        if (!current) return;
        const key = cacheScope.assetKey(assetId);
        const blob = await loadTimelineAssetBlob(
          cacheScope,
          assetId,
          loadAssetBlob,
          controller.signal,
        );
        if (!current || cacheScope.assetKey(assetId) !== key) return;
        if (blob === undefined) continue;
        const peaks = await getCachedWaveformPeaks(
          cacheScope,
          assetId,
          (signal) => decodeTimelineWaveform(blob, signal),
          controller.signal,
        );
        if (!current || cacheScope.assetKey(assetId) !== key) return;
        const hasAudio = peaks !== undefined && peaks.length > 0;
        setState((previous) => {
          if (cacheScope.assetKey(assetId) !== key) return previous;
          const known = previous.scope === cacheScope ? previous.known : new Map();
          const existing = known.get(assetId);
          if (existing?.key === key && existing.hasAudio === hasAudio) return previous;
          return { scope: cacheScope, known: new Map(known).set(assetId, { key, hasAudio }) };
        });
      }
    })();
    return () => {
      current = false;
      controller.abort();
    };
  }, [cacheScope, idsKey, loadAssetBlob, versionKey]);

  return useMemo(() => {
    const known = new Map<string, boolean>();
    const observed = new Map<string, string>(JSON.parse(versionKey) as [string, string][]);
    if (state.scope === cacheScope)
      for (const [id, value] of state.known)
        if (
          value.key === cacheScope.assetKey(id) &&
          (!observed.has(id) || observed.get(id) === value.key)
        )
          known.set(id, value.hasAudio);
    return known;
  }, [cacheScope, state, versionKey]);
}

/** A clip counts as near when it touches the visible span or lies within one screen width of it. */
function clipIsNearRange(
  startUs: number,
  durationUs: number,
  range: { readonly startUs: number; readonly endUs: number } | undefined,
): boolean {
  if (range === undefined) return true;
  const margin = Math.max(0, range.endUs - range.startUs);
  return startUs + durationUs >= range.startUs - margin && startUs <= range.endUs + margin;
}

/**
 * Display-only strips on the A1 lane: the audio of each video clip that has an
 * audio stream, under the clip's time span. They read the timeline and write
 * nothing, take no pointer events and never become part of a selection.
 */
export function TimelineLinkedAudioStrips({
  inputs,
  viewport,
  loadAssetBlob,
  visibleRangeUs,
  cacheScope,
  getProjectWaveformWitness,
  muted = false,
  isClipMuted,
}: {
  readonly inputs: LinkedAudioLaneInputs;
  readonly viewport: TimelineViewport;
  readonly loadAssetBlob?: ((assetId: string) => Promise<Blob | undefined>) | undefined;
  readonly cacheScope?: TimelineMediaCacheScope;
  readonly getProjectWaveformWitness?:
    ((assetId: string) => ProjectWaveformWitness | undefined) | undefined;
  /** The time span on screen. Only clips in (or near) it are probed; undefined probes every clip. */
  readonly visibleRangeUs?: { readonly startUs: number; readonly endUs: number } | undefined;
  /** Track-level mute state so muted A1/linked lanes dim the embedded ribbon truthfully (5B-06). */
  readonly muted?: boolean | undefined;
  /** Optional per-clip mute predicate (clip audio mute or parent video track mute). */
  readonly isClipMuted?: ((clipId: string) => boolean) | undefined;
}) {
  const [localCacheScope] = useState(() => new TimelineMediaCacheScope());
  const mediaCacheScope = cacheScope ?? localCacheScope;
  const rangeStartUs = visibleRangeUs?.startUs;
  const rangeEndUs = visibleRangeUs?.endUs;
  const assetIds = useMemo(() => {
    const range =
      rangeStartUs === undefined || rangeEndUs === undefined
        ? undefined
        : { startUs: rangeStartUs, endUs: rangeEndUs };
    return inputs.videoClips
      .filter((clip) => clipIsNearRange(clip.startUs, clip.durationUs, range))
      .map((clip) => clip.assetId);
  }, [inputs.videoClips, rangeStartUs, rangeEndUs]);
  const withAudio = useAssetsWithAudio(assetIds, loadAssetBlob, mediaCacheScope);
  const strips = useMemo(
    () =>
      linkedAudioStrips({
        videoClips: inputs.videoClips,
        a1Clips: inputs.a1Clips,
        hasAudioStream: (assetId) => withAudio.get(assetId),
      }),
    [inputs.videoClips, inputs.a1Clips, withAudio],
  );
  const { stacked, layerCount } = useMemo(() => stackLinkedAudioStrips(strips), [strips]);
  const clipsById = useMemo(
    () => new Map(inputs.videoClips.map((clip) => [clip.clipId, clip] as const)),
    [inputs.videoClips],
  );
  const mediaByStripKey = useMemo(() => {
    const map = new Map<string, ReturnType<typeof linkedStripMedia>>();
    for (const { strip } of stacked) {
      const clip = clipsById.get(strip.clipId);
      if (clip === undefined) continue;
      map.set(`${strip.clipId}-${strip.startUs}`, linkedStripMedia(clip, strip));
    }
    return map;
  }, [stacked, clipsById]);

  return (
    <>
      {stacked.map(({ strip, layer }) => {
        const clip = clipsById.get(strip.clipId);
        const stripMedia = mediaByStripKey.get(`${strip.clipId}-${strip.startUs}`);
        if (clip === undefined || stripMedia === undefined) return null;
        const leftPx = timeToPixel(strip.startUs, { ...viewport, originUs: 0 });
        const widthPx = Math.max(
          2,
          ((strip.endUs - strip.startUs) * viewport.pixelsPerSecond) / 1_000_000 - 1,
        );
        return (
          <span
            key={`${strip.clipId}-${strip.startUs}`}
            className="timeline-linked-audio-strip"
            data-linked-audio-clip={strip.clipId}
            data-start-us={strip.startUs}
            data-end-us={strip.endUs}
            aria-hidden="true"
            style={{
              left: `${leftPx}px`,
              width: `${widthPx}px`,
              ...(layerCount > 1
                ? {
                    top: `calc(0.2rem + (100% - 0.4rem) * ${layer} / ${layerCount})`,
                    height: `calc((100% - 0.4rem) / ${layerCount})`,
                    bottom: 'auto',
                  }
                : {}),
            }}
          >
            <TimelineElementMedia
              cacheScope={mediaCacheScope}
              kind="audio"
              widthPx={widthPx}
              pixelsPerSecond={viewport.pixelsPerSecond}
              media={stripMedia}
              projectWaveform={getProjectWaveformWitness?.(clip.assetId)}
              waveformRenderer="canvas"
              compactRibbon
              muted={muted || isClipMuted?.(strip.clipId) === true}
              sourceIdentity={`${strip.clipId}:${clip.assetId}:${mediaCacheScope.assetKey(clip.assetId)}`}
              {...(loadAssetBlob === undefined ? {} : { loadAssetBlob })}
            />
          </span>
        );
      })}
    </>
  );
}
