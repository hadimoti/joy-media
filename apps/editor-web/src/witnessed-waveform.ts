import {
  openPackedWaveformPeaks,
  type PackedWaveformPeaks,
  type WaveformPeakFailure,
  type WaveformPeakSourceRequest,
} from '@joy-media/audio-core';
import { BoundedFrameStore } from './timeline-frame-store.js';
import { WaveformPendingScheduler } from './waveform-pending-scheduler.js';
import { requestWaveformWithRetry } from './waveform-retry.js';

export interface ProjectWaveformWitness {
  readonly source: Extract<WaveformPeakSourceRequest, { kind: 'project' }>;
  readonly expectedHash: string;
  readonly expectedBytes: number;
}

type Outcome = { kind: 'ready'; peaks: PackedWaveformPeaks } | { kind: WaveformPeakFailure };
let pending = new WaveformPendingScheduler<Outcome>();
let cacheLifetime = new AbortController();
const projectPeaks = new BoundedFrameStore<
  string,
  { peaks: PackedWaveformPeaks; release: () => void }
>({
  maxEntries: 24,
  maxBytes: 16 * 1024 * 1024,
  estimateBytes: ({ peaks }) => peaks.byteLength,
  onEvict: (_key, value) => value.release(),
});

export interface WaveformConsumerProvenance {
  readonly rootId?: string | undefined;
  readonly streamVersion?: string | undefined;
  readonly channelCount?: number | undefined;
  readonly visible?: boolean | undefined;
}

export function witnessedWaveformCacheKey(
  source: WaveformPeakSourceRequest,
  sha256: string | undefined,
  expectedBytes?: number,
  generation?: string,
  provenance?: WaveformConsumerProvenance,
): string {
  return source.kind === 'project'
    ? JSON.stringify([
        'project',
        source.projectId,
        source.revision,
        source.projectAssetId,
        sha256,
        expectedBytes,
        generation,
        provenance?.streamVersion,
        provenance?.channelCount,
      ])
    : JSON.stringify([
        'library',
        provenance?.rootId,
        source.libraryWitness,
        source.assetId,
        provenance?.streamVersion,
        provenance?.channelCount,
      ]);
}

/** A project request may share only with the same saved revision and asset generation. */
export function requestWitnessedWaveform(
  source: WaveformPeakSourceRequest,
  signal: AbortSignal,
  expectedHash?: string,
  expectedBytes?: number,
  generation?: string,
  lifetime?: AbortSignal,
  provenance?: WaveformConsumerProvenance,
): Promise<Outcome> {
  signal = AbortSignal.any(
    lifetime ? [signal, lifetime, cacheLifetime.signal] : [signal, cacheLifetime.signal],
  );
  if (signal.aborted) return Promise.resolve({ kind: 'cancelled' });
  const sha256 =
    source.kind === 'project'
      ? expectedHash
      : source.assetId.startsWith('joylib-')
        ? source.assetId.slice('joylib-'.length)
        : undefined;
  if (source.kind === 'project' && (!sha256 || !/^[a-f0-9]{64}$/.test(sha256)))
    return Promise.resolve({ kind: 'stale' });
  const key = witnessedWaveformCacheKey(source, sha256, expectedBytes, generation, provenance);
  const cached = source.kind === 'project' && projectPeaks.get(key);
  if (cached) return Promise.resolve({ kind: 'ready', peaks: cached.peaks });

  const visible = provenance?.visible ?? true;
  return withWaveformLease<Outcome>(
    pending,
    key,
    signal,
    async (taskSignal) => {
      const result = await requestWaveformWithRetry(source, taskSignal);
      if (taskSignal.aborted) return { kind: 'cancelled' };
      if (result.kind !== 'ready') return result;
      if (
        !sha256 ||
        !/^[a-f0-9]{64}$/.test(sha256) ||
        result.identity.sha256 !== sha256 ||
        (expectedBytes !== undefined && result.identity.sourceBytes !== expectedBytes) ||
        (provenance?.channelCount !== undefined &&
          result.identity.channels !== provenance.channelCount)
      )
        return { kind: 'stale' };
      const peaks = openPackedWaveformPeaks(result.bytes, result.identity);
      if (source.kind === 'project' && generation !== undefined && lifetime && !lifetime.aborted) {
        const expire = () => {
          projectPeaks.delete(key);
        };
        lifetime.addEventListener('abort', expire, { once: true });
        projectPeaks.put(key, {
          peaks,
          release: () => lifetime.removeEventListener('abort', expire),
        });
      }
      return { kind: 'ready', peaks };
    },
    visible,
  ).catch(() => ({ kind: signal.aborted ? 'cancelled' : 'unavailable' }));
}

function withWaveformLease<T>(
  scheduler: WaveformPendingScheduler<T>,
  key: string,
  signal: AbortSignal,
  load: (signal: AbortSignal) => Promise<T>,
  visible = true,
): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let release: (() => void) | undefined;
    const finish = (value: T) => {
      signal.removeEventListener('abort', abort);
      resolve(value);
    };
    const fail = (error: unknown) => {
      signal.removeEventListener('abort', abort);
      reject(error);
    };
    const abort = () => {
      release?.();
      fail(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      release = scheduler.acquire(key, key, visible, load, finish, fail);
    } catch (error) {
      fail(error);
    }
  });
}

export function clearWitnessedWaveforms(): void {
  cacheLifetime.abort();
  cacheLifetime = new AbortController();
  pending.dispose();
  pending = new WaveformPendingScheduler<Outcome>();
  projectPeaks.clear();
  hashing.dispose();
  hashing = new WaveformPendingScheduler<string>();
}

const verifiedHashes = new WeakMap<Blob, { key: string; digest?: string }>();
let hashing = new WaveformPendingScheduler<string>();
let blobOrdinal = 0;

/** Fine decode and codec fallback can reuse a digest for the same immutable Blob. */
export async function waveformBlobMatches(
  blob: Blob,
  hash: string | undefined,
  signal: AbortSignal,
  bytes?: number,
): Promise<boolean> {
  signal.throwIfAborted();
  if (!hash || !/^[a-f0-9]{64}$/.test(hash) || (bytes !== undefined && blob.size !== bytes))
    return false;
  let entry = verifiedHashes.get(blob);
  if (!entry) {
    entry = { key: String(++blobOrdinal) };
    verifiedHashes.set(blob, entry);
  }
  if (entry.digest !== undefined) return entry.digest === hash;
  const record = entry;
  const digest = await withWaveformLease(
    hashing,
    entry.key,
    AbortSignal.any([signal, cacheLifetime.signal]),
    async (taskSignal) => {
      const { sha256OfBlob } = await import('./blob-sha256.js');
      const actual = await sha256OfBlob(blob, { signal: taskSignal });
      taskSignal.throwIfAborted();
      record.digest = actual;
      return actual;
    },
  );
  return digest === hash;
}
