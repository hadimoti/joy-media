import { paintWaveform } from './waveform-canvas-painter.js';
import { useDevicePixelRatio } from './monitor/MonitorViewport.js';
import type { AuditionSource } from './library-audio-audition.js';
import { decodeSourcePeaks, type TimelineMediaCacheScope } from './timeline-media-cache.js';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { type PackedWaveformPeaks, type WaveformPeakSourceRequest } from '@joy-media/audio-core';
import { requestWitnessedWaveform, waveformBlobMatches } from './witnessed-waveform.js';
import { WaveformPendingScheduler } from './waveform-pending-scheduler.js';
import { WaveformPreviewCache } from './waveform-preview-cache.js';

type Preview = ReturnType<PackedWaveformPeaks['cardPreview']>;
type Failure =
  'invalid' | 'cancelled' | 'stale' | 'missing' | 'unsupported' | 'unavailable' | 'busy';
type Outcome =
  | { kind: 'ready' | 'silent'; preview: Preview; durationUs?: number | undefined }
  | { kind: Failure };
const scheduler = new WaveformPendingScheduler<Outcome>(2, 256);

// Symbol owners distinguish independent library lifetimes even when their logical
// source keys coincide. Weak keys do not retain closed panels. Registered
// symbols have stable global keys and need no retained owner map. Older engines
// fall back to per-view isolation for non-registered symbols.
const ownerIds = new WeakMap<object, number>();
let nextOwnerId = 0;
function waveformOwnerId(owner: symbol, fallback: number): string {
  const registered = Symbol.keyFor(owner);
  if (registered !== undefined) return JSON.stringify(['registered', registered]);
  try {
    const key = owner as unknown as object;
    let id = ownerIds.get(key);
    if (id === undefined) {
      id = ++nextOwnerId;
      ownerIds.set(key, id);
    }
    return JSON.stringify(['local', id]);
  } catch {
    return JSON.stringify(['view', fallback]);
  }
}

function previewKind(preview: Preview): 'ready' | 'silent' | 'unavailable' {
  const samples = preview
    .flat()
    .filter((peak): peak is NonNullable<typeof peak> => peak !== undefined);
  return samples.length === 0
    ? 'unavailable'
    : samples.every((p) => p.min === 0 && p.max === 0)
      ? 'silent'
      : 'ready';
}
const labels: Record<'pending' | 'ready' | 'silent' | Failure, string> = {
  pending: 'Audio waveform loading',
  ready: 'Audio waveform',
  silent: 'Silent audio waveform',
  invalid: 'Audio waveform request invalid',
  cancelled: 'Audio waveform cancelled',
  stale: 'Audio waveform source changed',
  missing: 'Audio source missing',
  unsupported: 'Audio waveform unsupported',
  unavailable: 'Audio waveform unavailable',
  busy: 'Audio waveform busy',
};
const cache = new WaveformPreviewCache(512 * 1024);
const durations = new Map<string, number>();
const owners = new Map<string, number>();

export function libraryWaveformCacheStats() {
  return {
    ...cache.stats(),
    activeOwners: owners.size,
    retainedDurations: durations.size,
  };
}

export function clearLibraryWaveformCache(): void {
  cache.clear();
  durations.clear();
  owners.clear();
}

function keep(key: string, value: Preview, durationUs?: number): void {
  if (!owners.has(key)) return;
  cache.put(key, value);
  if (durationUs !== undefined) durations.set(key, durationUs);
  else durations.delete(key);
}
function releaseOwner(key: string) {
  const count = (owners.get(key) ?? 1) - 1;
  if (count > 0) owners.set(key, count);
  else {
    owners.delete(key);
    cache.delete(key);
    durations.delete(key);
  }
}
/** Caller must rotate libraryWitness when its source generation changes. */
export function LibraryWaveform({
  libraryWitness,
  rootId,
  streamVersion,
  channelCount,
  original,
  assetId,
  playing,
  progress = 0,
  onDuration,
}: {
  readonly libraryWitness: string | undefined;
  readonly rootId?: string | undefined;
  readonly streamVersion?: string | undefined;
  readonly channelCount?: number | undefined;
  readonly original?: AuditionSource;
  readonly assetId: string;
  readonly playing: boolean;
  readonly progress?: number;
  readonly onDuration?: ((durationSeconds: number) => void) | undefined;
}) {
  return (
    <WitnessedWaveform
      source={libraryWitness ? { kind: 'library', libraryWitness, assetId } : undefined}
      rootId={rootId}
      streamVersion={streamVersion}
      channelCount={channelCount}
      original={original}
      playing={playing}
      progress={progress}
      onDuration={onDuration}
    />
  );
}
/** Project requests are bound to a saved project revision and project-owned asset ID. */
export function ProjectWaveform({
  projectId,
  projectAssetId,
  revision,
  expectedHash,
  expectedBytes,
  streamVersion,
  channelCount,
  cacheScope,
  readOriginal,
  playing,
  progress = 0,
  sourceTimeUs,
  onDuration,
}: {
  readonly projectId: string;
  readonly projectAssetId: string;
  readonly revision: string;
  readonly expectedHash: string;
  readonly expectedBytes?: number;
  readonly streamVersion?: string | undefined;
  readonly channelCount?: number | undefined;
  readonly cacheScope?: TimelineMediaCacheScope;
  readonly readOriginal?: (signal: AbortSignal) => Promise<Blob | undefined>;
  readonly playing: boolean;
  readonly progress?: number;
  readonly sourceTimeUs?: number | undefined;
  readonly onDuration?: ((durationSeconds: number) => void) | undefined;
}) {
  const generation = useSyncExternalStore(
    cacheScope?.subscribe ?? subscribeNoScope,
    () => cacheScope?.assetKey(projectAssetId),
    () => cacheScope?.assetKey(projectAssetId),
  );
  return (
    <WitnessedWaveform
      source={{ kind: 'project', projectId, projectAssetId, revision }}
      expectedHash={expectedHash}
      expectedBytes={expectedBytes}
      streamVersion={streamVersion}
      channelCount={channelCount}
      generation={generation}
      lifetime={cacheScope?.assetSignal(projectAssetId)}
      readProjectOriginal={readOriginal}
      playing={playing}
      progress={progress}
      sourceTimeUs={sourceTimeUs}
      onDuration={onDuration}
    />
  );
}
const subscribeNoScope = () => () => {};

function WitnessedWaveform({
  source,
  rootId,
  expectedHash,
  expectedBytes,
  streamVersion,
  channelCount,
  generation,
  lifetime,
  readProjectOriginal,
  original,
  playing,
  progress,
  sourceTimeUs,
  onDuration,
}: {
  readonly source: WaveformPeakSourceRequest | undefined;
  readonly rootId?: string | undefined;
  readonly original?: AuditionSource | undefined;
  readonly expectedHash?: string;
  readonly expectedBytes?: number | undefined;
  readonly streamVersion?: string | undefined;
  readonly channelCount?: number | undefined;
  readonly generation?: string | undefined;
  readonly lifetime?: AbortSignal | undefined;
  readonly readProjectOriginal?: ((signal: AbortSignal) => Promise<Blob | undefined>) | undefined;
  readonly playing: boolean;
  readonly progress: number;
  readonly sourceTimeUs?: number | undefined;
  readonly onDuration?: ((durationSeconds: number) => void) | undefined;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const pixelRatio = useDevicePixelRatio();
  const fallbackOwner = useMemo(
    () => ({ owner: original?.owner, id: ++nextOwnerId }),
    [original?.owner],
  );
  const ownerId = original ? waveformOwnerId(original.owner, fallbackOwner.id) : undefined;
  const key = JSON.stringify([
    source,
    rootId,
    expectedHash,
    expectedBytes,
    streamVersion,
    channelCount,
    generation,
    original?.key,
    ownerId,
  ]);
  const reader = useRef(readProjectOriginal ?? original?.readOriginal);
  const onDurationRef = useRef(onDuration);
  useEffect(() => {
    reader.current = readProjectOriginal ?? original?.readOriginal;
  }, [original, readProjectOriginal]);
  useEffect(() => {
    onDurationRef.current = onDuration;
  }, [onDuration]);
  const [state, setState] = useState<{
    key: string;
    kind: 'pending' | 'ready' | 'silent' | Failure;
    preview?: Preview;
    durationUs?: number | undefined;
  }>({ key, kind: 'pending' });
  useEffect(() => {
    const node = canvas.current;
    if (!node) return;
    const [requestSource, root, hash, bytes, version, channels, sourceGeneration] = JSON.parse(
      key,
    ) as [
      WaveformPeakSourceRequest | null,
      string | null,
      string | null,
      number | null,
      string | null,
      number | null,
      string | null,
    ];
    const readOriginal = reader.current;
    let alive = true,
      visible = false,
      visibilityEpoch = 0,
      release: (() => void) | undefined;
    owners.set(key, (owners.get(key) ?? 0) + 1);
    setState({ key, kind: 'pending' });
    const begin = () => {
      if (!alive || !visible || release) return;
      const epoch = visibilityEpoch;
      const cached = cache.get(key);
      if (cached) {
        const kind = previewKind(cached);
        const cachedDurationUs = durations.get(key);
        if (cachedDurationUs !== undefined && cachedDurationUs > 0)
          onDurationRef.current?.(cachedDurationUs / 1_000_000);
        setState({ key, kind, preview: cached, durationUs: cachedDurationUs });
        return;
      }
      try {
        release = scheduler.acquire(
          key,
          key,
          true,
          async (consumerSignal) => {
            const signal = lifetime ? AbortSignal.any([consumerSignal, lifetime]) : consumerSignal;
            const result =
              requestSource &&
              (await requestWitnessedWaveform(
                requestSource,
                signal,
                hash ?? undefined,
                bytes ?? undefined,
                sourceGeneration ?? undefined,
                lifetime,
                {
                  rootId: root ?? undefined,
                  streamVersion: version ?? undefined,
                  channelCount: channels ?? undefined,
                  visible: true,
                },
              ));
            if (signal.aborted) return { kind: 'cancelled' } as const;
            // Only unsupported formats or browser originals can bypass the packed WAV path.
            // A stale or missing desktop source must never fall back to another generation.
            if (
              readOriginal &&
              (requestSource?.kind === 'project'
                ? result?.kind === 'unsupported'
                : !result || result.kind === 'unsupported')
            ) {
              const blob = await readOriginal(signal);
              if (signal.aborted) return { kind: 'cancelled' } as const;
              if (!blob) return { kind: 'unavailable' } as const;
              if (
                requestSource?.kind === 'project' &&
                !(await waveformBlobMatches(blob, hash ?? undefined, signal, bytes ?? undefined))
              )
                return { kind: 'stale' } as const;
              const preview = await decodeSourcePeaks(blob, true, signal);
              if (signal.aborted) return { kind: 'cancelled' } as const;
              if (!preview) return { kind: 'unsupported' } as const;
              const kind = previewKind(preview);
              return kind === 'unavailable' ? { kind } : { kind, preview };
            }
            if (!requestSource || !result) return { kind: 'unavailable' } as const;
            if (result.kind !== 'ready') return { kind: result.kind };
            const preview = result.peaks.cardPreview(80);
            const kind = previewKind(preview);
            const { sampleCount, sampleRate } = result.peaks.identity;
            const durationUs = (sampleCount * 1_000_000) / sampleRate;
            return kind === 'unavailable' ? { kind } : { kind, preview, durationUs };
          },
          (outcome) => {
            if (!alive || !visible || lifetime?.aborted || epoch !== visibilityEpoch) return;
            if (outcome.kind === 'ready' || outcome.kind === 'silent') {
              keep(key, outcome.preview, outcome.durationUs);
              if (outcome.durationUs !== undefined && outcome.durationUs > 0)
                onDurationRef.current?.(outcome.durationUs / 1_000_000);
              setState({
                key,
                kind: outcome.kind,
                preview: outcome.preview,
                durationUs: outcome.durationUs,
              });
            } else setState({ key, kind: outcome.kind });
          },
          () => {
            if (alive && visible && epoch === visibilityEpoch)
              setState({ key, kind: 'unavailable' });
          },
        );
      } catch {
        if (alive && visible && epoch === visibilityEpoch) setState({ key, kind: 'unavailable' });
      }
    };
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? undefined
        : new IntersectionObserver((entries) => {
            if (!alive || entries.length === 0) return;
            // A single observed canvas may cross the viewport twice in one delivery.
            if (entries.at(-1)!.isIntersecting) {
              if (!visible) {
                visible = true;
                visibilityEpoch++;
              }
              begin();
            } else if (visible) {
              visible = false;
              visibilityEpoch++;
              release?.();
              release = undefined;
              setState({ key, kind: 'pending' });
            }
          });
    if (observer) observer.observe(node);
    else {
      visible = true;
      begin();
    }
    return () => {
      alive = false;
      visible = false;
      visibilityEpoch++;
      observer?.disconnect();
      release?.();
      releaseOwner(key);
    };
  }, [key, lifetime]);
  useEffect(() => {
    const node = canvas.current;
    if (!node) return;
    const ctx = node.getContext('2d');
    if (!ctx) return;
    const draw = () => {
      const rect = node.getBoundingClientRect();
      const width = Math.max(1, rect.width),
        height = Math.max(1, rect.height),
        dpr = window.devicePixelRatio || pixelRatio;
      const pixelsWide = Math.max(1, Math.round(width * dpr));
      const pixelsHigh = Math.max(1, Math.round(height * dpr));
      if (node.width !== pixelsWide) node.width = pixelsWide;
      if (node.height !== pixelsHigh) node.height = pixelsHigh;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (
        state.key !== key ||
        (state.kind !== 'ready' && state.kind !== 'silent') ||
        !state.preview
      ) {
        ctx.fillStyle = '#9ca7b7';
        if (state.key === key && state.kind !== 'pending') {
          const midY = height / 2;
          const barW = 2;
          const barHeights = [6, 12, 16, 10, 14, 8];
          const gap = 3;
          const totalW = barHeights.length * barW + (barHeights.length - 1) * gap;
          const startX = (width - totalW) / 2;
          if (typeof ctx.fillRect === 'function') {
            barHeights.forEach((h, i) => {
              ctx.fillRect(startX + i * (barW + gap), midY - h / 2, barW, h);
            });
          }
        } else {
          ctx.textAlign = 'center';
          ctx.fillText('…', width / 2, height / 2);
        }
        return;
      }
      const ratio =
        sourceTimeUs === undefined
          ? progress
          : state.durationUs && state.durationUs > 0
            ? sourceTimeUs / state.durationUs
            : 0;
      paintWaveform(
        ctx,
        state.preview,
        width,
        height,
        dpr,
        playing && Number.isFinite(ratio) ? ratio : 0,
      );
    };
    draw();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(draw);
    observer?.observe(node);
    window.addEventListener('resize', draw);
    return () => {
      window.removeEventListener('resize', draw);
      observer?.disconnect();
    };
  }, [key, state, playing, progress, sourceTimeUs, pixelRatio]);
  return (
    <canvas
      ref={canvas}
      role="img"
      aria-label={labels[state.key === key ? state.kind : 'pending']}
      data-waveform-state={state.key === key ? state.kind : 'pending'}
      className="waveform-preview-canvas"
      style={{ width: '100%', height: '100%' }}
    />
  );
}
