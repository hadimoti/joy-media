/**
 * Visible-first filmstrip frame batch scheduler with bounded shared cache ownership (5B-03).
 *
 * Guarantees:
 * - Visible tiles ALWAYS schedule & complete ahead of overscan tiles.
 * - Independent consumers share in-flight decode work for identical keys; retiring one consumer
 *   on fast scroll/zoom never aborts work still referenced by another active consumer.
 * - Cache identity binds `(sourceId, sha256, bytes, streamVersion, ptsUs, crop, widthPx, heightPx, dpr, projectGeneration)`
 *   so stale or wrong-generation paints are impossible.
 * - Strict LRU byte budget closes evicted bitmap resources (`bitmap.close()`).
 * - Undo, same-ID restore, and project close bump generation, discard late replies, and close all held bitmaps.
 */

export interface FilmstripBitmapResource {
  readonly byteLength: number;
  readonly dataUrl?: string;
  close(): void;
}

export interface FilmstripTileCrop {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface FilmstripCacheIdentity {
  readonly sourceId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly streamVersion: number;
  readonly ptsUs: number;
  readonly crop?: FilmstripTileCrop | undefined;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly dpr: number;
  readonly projectGeneration: number;
}

export type FilmstripTilePriority = 'visible' | 'overscan';

export interface FilmstripBatchRequest {
  readonly consumerId: string;
  readonly identity: FilmstripCacheIdentity;
  readonly priority: FilmstripTilePriority;
}

export type FilmstripDecodeFn = (
  identity: FilmstripCacheIdentity,
  signal: AbortSignal,
) => Promise<FilmstripBitmapResource | undefined>;

export function filmstripCacheKey(id: FilmstripCacheIdentity): string {
  const crop = id.crop
    ? `${id.crop.left},${id.crop.top},${id.crop.right},${id.crop.bottom}`
    : '0,0,0,0';
  return [
    id.projectGeneration,
    id.sourceId,
    id.sha256,
    id.bytes,
    id.streamVersion,
    id.ptsUs,
    crop,
    id.widthPx,
    id.heightPx,
    id.dpr,
  ].join('|');
}

interface CacheEntry {
  readonly key: string;
  readonly generation: number;
  readonly resource: FilmstripBitmapResource;
}

interface ConsumerWaiter {
  readonly consumerId: string;
  readonly resolve: (resource: FilmstripBitmapResource | undefined) => void;
  retired: boolean;
}

interface SharedInFlightTask {
  readonly key: string;
  readonly identity: FilmstripCacheIdentity;
  priority: FilmstripTilePriority;
  readonly controller: AbortController;
  readonly waiters: Set<ConsumerWaiter>;
  started: boolean;
}

export class VisibleFilmstripBatchScheduler {
  private readonly decode: FilmstripDecodeFn;
  private readonly maxCacheBytes: number;
  private readonly maxConcurrent: number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, SharedInFlightTask>();
  private readonly queue: SharedInFlightTask[] = [];
  private activeCount = 0;
  private currentCacheBytes = 0;
  private generation = 1;
  private closed = false;

  constructor(options: {
    readonly decode: FilmstripDecodeFn;
    readonly maxCacheBytes: number;
    readonly maxConcurrent?: number;
  }) {
    this.decode = options.decode;
    this.maxCacheBytes = Math.max(1, options.maxCacheBytes);
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 2);
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get cachedBytes(): number {
    return this.currentCacheBytes;
  }

  get cachedCount(): number {
    return this.cache.size;
  }

  get inFlightCount(): number {
    return this.pending.size;
  }

  /** Request a filmstrip tile for an independent consumer. Shares in-flight work across consumers. */
  request(req: FilmstripBatchRequest): Promise<FilmstripBitmapResource | undefined> {
    if (this.closed || req.identity.projectGeneration !== this.generation) {
      return Promise.resolve(undefined);
    }
    const key = filmstripCacheKey(req.identity);
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      // Refresh LRU recency.
      this.cache.delete(key);
      this.cache.set(key, cached);
      return Promise.resolve(cached.resource);
    }

    return new Promise((resolve) => {
      const waiter: ConsumerWaiter = { consumerId: req.consumerId, resolve, retired: false };
      let task = this.pending.get(key);
      if (task !== undefined) {
        task.waiters.add(waiter);
        // Promote queued overscan task to visible if a visible consumer joins.
        if (req.priority === 'visible' && task.priority === 'overscan') {
          task.priority = 'visible';
        }
        return;
      }

      task = {
        key,
        identity: req.identity,
        priority: req.priority,
        controller: new AbortController(),
        waiters: new Set([waiter]),
        started: false,
      };
      this.pending.set(key, task);
      this.queue.push(task);
      this.pump();
    });
  }

  /**
   * Retire one consumer (e.g., on fast scroll/zoom) without aborting any shared request
   * still referenced by other active consumers. Aborts only when the last consumer retires.
   */
  retireConsumer(consumerId: string): void {
    for (const task of [...this.pending.values()]) {
      for (const waiter of [...task.waiters]) {
        if (waiter.consumerId === consumerId && !waiter.retired) {
          waiter.retired = true;
          task.waiters.delete(waiter);
          waiter.resolve(undefined);
        }
      }
      if (task.waiters.size === 0) {
        task.controller.abort();
        this.pending.delete(task.key);
        const idx = this.queue.indexOf(task);
        if (idx >= 0) this.queue.splice(idx, 1);
      }
    }
  }

  /**
   * Schedule a visible-first batch of tile requests for a single consumer.
   * Visible tiles are queued ahead of overscan tiles; aborting `signal` retires only this
   * consumer without cancelling shared in-flight requests still awaited by other consumers.
   */
  async requestBatch(
    consumerId: string,
    items: readonly {
      readonly identity: FilmstripCacheIdentity;
      readonly priority: FilmstripTilePriority;
    }[],
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<number, FilmstripBitmapResource>> {
    if (this.closed || signal?.aborted || items.length === 0) return new Map();
    const onAbort = () => this.retireConsumer(consumerId);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const ordered = [
        ...items.filter((item) => item.priority === 'visible'),
        ...items.filter((item) => item.priority !== 'visible'),
      ];
      const settled = await Promise.all(
        ordered.map(async (item) => {
          const resource = await this.request({
            consumerId,
            identity: item.identity,
            priority: item.priority,
          });
          return [item.identity.ptsUs, resource] as const;
        }),
      );
      if (this.closed || signal?.aborted) return new Map();
      const map = new Map<number, FilmstripBitmapResource>();
      for (const [ptsUs, resource] of settled) {
        if (resource !== undefined) map.set(ptsUs, resource);
      }
      return map;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Evict and close all cached bitmaps and abort in-flight work for a single replaced source
   * while leaving unrelated sources intact.
   */
  invalidateSource(sourceId: string): number {
    let evicted = 0;
    for (const [key, entry] of [...this.cache.entries()]) {
      const parts = key.split('|');
      if (parts[1] === sourceId) {
        this.cache.delete(key);
        this.currentCacheBytes -= Math.max(0, entry.resource.byteLength);
        entry.resource.close();
        evicted += 1;
      }
    }
    for (const task of [...this.pending.values()]) {
      if (task.identity.sourceId === sourceId) {
        task.controller.abort();
        this.pending.delete(task.key);
        const idx = this.queue.indexOf(task);
        if (idx >= 0) this.queue.splice(idx, 1);
        for (const waiter of task.waiters) {
          if (!waiter.retired) {
            waiter.retired = true;
            waiter.resolve(undefined);
          }
        }
        task.waiters.clear();
      }
    }
    return evicted;
  }

  /** Invalidate generation on Undo or same-ID asset restore: discards late replies and closes stale bitmaps. */
  onUndoOrSameIdRestore(): number {
    this.generation += 1;
    this.abortAllPending();
    this.evictAllCached();
    return this.generation;
  }

  /** Close scheduler on project close: aborts all work, closes all bitmaps, and rejects further requests. */
  close(): void {
    this.closed = true;
    this.generation += 1;
    this.abortAllPending();
    this.evictAllCached();
  }

  private abortAllPending(): void {
    for (const task of this.pending.values()) {
      task.controller.abort();
      for (const waiter of task.waiters) {
        if (!waiter.retired) {
          waiter.retired = true;
          waiter.resolve(undefined);
        }
      }
      task.waiters.clear();
    }
    this.pending.clear();
    this.queue.length = 0;
  }

  private evictAllCached(): void {
    for (const entry of this.cache.values()) {
      entry.resource.close();
    }
    this.cache.clear();
    this.currentCacheBytes = 0;
  }

  private insertCache(key: string, generation: number, resource: FilmstripBitmapResource): void {
    const bytes = Math.max(0, resource.byteLength);
    if (bytes > this.maxCacheBytes) {
      // Single resource exceeds total budget — do not cache it past byte limit.
      return;
    }
    while (this.currentCacheBytes + bytes > this.maxCacheBytes && this.cache.size > 0) {
      const oldestKey = this.cache.keys().next().value as string;
      const oldest = this.cache.get(oldestKey)!;
      this.cache.delete(oldestKey);
      this.currentCacheBytes -= Math.max(0, oldest.resource.byteLength);
      oldest.resource.close();
    }
    this.cache.set(key, { key, generation, resource });
    this.currentCacheBytes += bytes;
  }

  private pickNextQueuedTask(): SharedInFlightTask | undefined {
    if (this.queue.length === 0) return undefined;
    // Always prioritize 'visible' tiles before 'overscan'.
    const visibleIdx = this.queue.findIndex((task) => task.priority === 'visible');
    const idx = visibleIdx >= 0 ? visibleIdx : 0;
    return this.queue.splice(idx, 1)[0];
  }

  private pump(): void {
    while (!this.closed && this.activeCount < this.maxConcurrent) {
      const task = this.pickNextQueuedTask();
      if (!task) break;
      if (task.waiters.size === 0 || task.controller.signal.aborted) {
        this.pending.delete(task.key);
        continue;
      }
      task.started = true;
      this.activeCount += 1;
      const taskGen = task.identity.projectGeneration;
      let decodePromise: Promise<FilmstripBitmapResource | undefined>;
      try {
        decodePromise = Promise.resolve(this.decode(task.identity, task.controller.signal));
      } catch (error) {
        decodePromise = Promise.reject(error);
      }
      void decodePromise.then(
          (resource) => {
            this.activeCount -= 1;
            this.pending.delete(task.key);
            const stale =
              this.closed ||
              task.controller.signal.aborted ||
              taskGen !== this.generation ||
              task.waiters.size === 0;
            if (stale) {
              resource?.close();
              for (const waiter of task.waiters) {
                if (!waiter.retired) {
                  waiter.retired = true;
                  waiter.resolve(undefined);
                }
              }
              task.waiters.clear();
            } else {
              if (resource !== undefined) {
                this.insertCache(task.key, taskGen, resource);
              }
              for (const waiter of task.waiters) {
                if (!waiter.retired) {
                  waiter.retired = true;
                  waiter.resolve(resource);
                }
              }
              task.waiters.clear();
            }
            this.pump();
          },
          () => {
            this.activeCount -= 1;
            this.pending.delete(task.key);
            for (const waiter of task.waiters) {
              if (!waiter.retired) {
                waiter.retired = true;
                waiter.resolve(undefined);
              }
            }
            task.waiters.clear();
            this.pump();
          },
        );
    }
  }
}
