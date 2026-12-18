/**
 * Reference-counted waveform UI consumer lease & cache manager (1C.2-02, 1C.2-08).
 *
 * Ensures audio cards in Media, Project Bin, and Voices share one bounded waveform cache,
 * cancel in-flight decodes when consumers unmount or switch project/root scope, reject stale
 * results, and never fall back to fake static audio bar arrays.
 */

export interface WaveformPeaksPayload {
  readonly key: string;
  readonly peaks: readonly number[];
  readonly durationSec: number;
  readonly sampleRate: number;
}

export interface WaveformLeaseSnapshot {
  readonly activeLeases: number;
  readonly cachedEntries: number;
  readonly cachedBytes: number;
  readonly inflightDecodes: number;
  readonly canceledDecodes: number;
  readonly staleRejections: number;
}

export interface WaveformUiLeaseManager {
  readonly acquire: (
    consumerId: string,
    key: string,
    decode: (signal: AbortSignal) => Promise<WaveformPeaksPayload>,
  ) => Promise<WaveformPeaksPayload | undefined>;
  readonly release: (consumerId: string, key: string) => void;
  readonly releaseConsumer: (consumerId: string) => void;
  readonly retireScope: () => void;
  readonly getCached: (key: string) => WaveformPeaksPayload | undefined;
  readonly snapshot: () => WaveformLeaseSnapshot;
}

export function createWaveformUiLeaseManager(options?: {
  readonly maxEntries?: number;
}): WaveformUiLeaseManager {
  const maxEntries = Math.max(4, options?.maxEntries ?? 96);
  const cache = new Map<string, WaveformPeaksPayload>();
  const leasesByKey = new Map<string, Set<string>>();
  const inflight = new Map<
    string,
    {
      readonly controller: AbortController;
      readonly promise: Promise<WaveformPeaksPayload | undefined>;
      readonly generation: number;
    }
  >();
  let generation = 0;
  let canceledDecodes = 0;
  let staleRejections = 0;

  const evictIfNeeded = () => {
    while (cache.size > maxEntries) {
      let evicted = false;
      for (const candidateKey of cache.keys()) {
        if ((leasesByKey.get(candidateKey)?.size ?? 0) === 0) {
          cache.delete(candidateKey);
          evicted = true;
          break;
        }
      }
      if (!evicted) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }
  };

  const acquire = async (
    consumerId: string,
    key: string,
    decode: (signal: AbortSignal) => Promise<WaveformPeaksPayload>,
  ): Promise<WaveformPeaksPayload | undefined> => {
    let consumers = leasesByKey.get(key);
    if (consumers === undefined) {
      consumers = new Set<string>();
      leasesByKey.set(key, consumers);
    }
    consumers.add(consumerId);

    const cached = cache.get(key);
    if (cached !== undefined) {
      // Refresh LRU order.
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }

    const existing = inflight.get(key);
    if (existing !== undefined) return existing.promise;

    const myGen = generation;
    const controller = new AbortController();
    const promise = (async (): Promise<WaveformPeaksPayload | undefined> => {
      try {
        const payload = await decode(controller.signal);
        if (
          controller.signal.aborted ||
          myGen !== generation ||
          (leasesByKey.get(key)?.size ?? 0) === 0
        ) {
          staleRejections += 1;
          return undefined;
        }
        cache.set(key, payload);
        evictIfNeeded();
        return payload;
      } catch {
        return undefined;
      } finally {
        if (inflight.get(key)?.controller === controller) {
          inflight.delete(key);
        }
      }
    })();

    inflight.set(key, { controller, promise, generation: myGen });
    return promise;
  };

  const release = (consumerId: string, key: string) => {
    const consumers = leasesByKey.get(key);
    if (consumers === undefined) return;
    consumers.delete(consumerId);
    if (consumers.size === 0) {
      leasesByKey.delete(key);
      const pending = inflight.get(key);
      if (pending !== undefined) {
        pending.controller.abort();
        inflight.delete(key);
        canceledDecodes += 1;
      }
    }
  };

  const releaseConsumer = (consumerId: string) => {
    for (const [key, consumers] of [...leasesByKey.entries()]) {
      if (consumers.has(consumerId)) release(consumerId, key);
    }
  };

  const retireScope = () => {
    generation += 1;
    for (const pending of inflight.values()) {
      pending.controller.abort();
      canceledDecodes += 1;
    }
    inflight.clear();
    leasesByKey.clear();
    cache.clear();
  };

  return {
    acquire,
    release,
    releaseConsumer,
    retireScope,
    getCached: (key) => cache.get(key),
    snapshot: () => {
      let activeLeases = 0;
      for (const consumers of leasesByKey.values()) activeLeases += consumers.size;
      let cachedBytes = 0;
      for (const payload of cache.values()) cachedBytes += payload.peaks.length * 4;
      return {
        activeLeases,
        cachedEntries: cache.size,
        cachedBytes,
        inflightDecodes: inflight.size,
        canceledDecodes,
        staleRejections,
      };
    },
  };
}
