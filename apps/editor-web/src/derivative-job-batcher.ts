import type { BrowserDerivative, BrowserJob } from './control-plane-client.js';
import { assetLibraryItemKey, type AssetLibraryItem } from './asset-library-state.js';
import type {
  DerivativeBatchEntry,
  DerivativeBatchTargetRequest,
  DerivativeQueryTelemetry,
} from './local-media-client.js';
import { getDerivativeQueryTelemetry } from './local-media-client.js';

export interface DerivativeLibraryItemLike {
  readonly asset: {
    readonly id: string;
    readonly projectId?: string;
  };
  readonly source?: {
    readonly root?: string;
  };
  readonly libraryRoot?: string;
  readonly additionalLibrary?: boolean;
}

export type DerivativeExecutionMode = 'desktop-tracked' | 'browser';

export interface DerivativeBatchClientLike {
  derivatives(projectId: string, assetId: string): Promise<readonly BrowserDerivative[]>;
  derivativesBatch?: (
    targets: readonly DerivativeBatchTargetRequest[],
    options?: {
      readonly maxConcurrency?: number;
      readonly signal?: AbortSignal;
    },
  ) => Promise<ReadonlyMap<string, DerivativeBatchEntry>>;
  trackedDerivativeJobCount?: (projectId: string, assetId: string) => number;
}

export interface DerivativeTargetDescriptor {
  readonly itemKey: string;
  readonly projectId: string;
  readonly assetId: string;
  readonly rootKey: string;
  readonly isAdditionalRoot: boolean;
  readonly visible?: boolean;
}

export interface DerivativeBatchItemOutcome {
  readonly itemKey: string;
  readonly projectId: string;
  readonly assetId: string;
  readonly rootKey: string;
  readonly isAdditionalRoot: boolean;
  readonly derivatives: readonly BrowserDerivative[];
  readonly activeJobs: readonly BrowserJob[];
  readonly progressPercent?: number;
  readonly source: 'tracked-job-ipc' | 'untracked-noop' | 'browser-derivative';
}

export interface DerivativeBatchMetricsSnapshot {
  readonly mode: DerivativeExecutionMode;
  readonly assetIterations: number;
  readonly assetsWithTrackedJobs: number;
  readonly activeJobsMatched: number;
  readonly actualIpcCalls: number;
  readonly dedupedJobQueries: number;
  readonly browserDerivativeCalls: number;
  readonly additionalRootItemsResolved: number;
  readonly cancelledBatches: number;
  readonly staleResultsDropped: number;
  readonly peakInFlightRequests: number;
  readonly clientTelemetryDelta: {
    readonly assetIterations: number;
    readonly actualIpcCalls: number;
    readonly dedupedJobQueries: number;
  };
}

export interface DerivativeBatchRunResult {
  readonly generation: number;
  readonly cancelled: boolean;
  readonly stale: boolean;
  readonly applied: boolean;
  readonly byItemKey: ReadonlyMap<string, DerivativeBatchItemOutcome>;
  readonly metrics: DerivativeBatchMetricsSnapshot;
}

export interface DerivativeJobBatcherOptions {
  readonly client: DerivativeBatchClientLike;
  readonly mode?: DerivativeExecutionMode;
  readonly maxConcurrency?: number;
  readonly generateBrowserDerivative?: (
    target: DerivativeTargetDescriptor,
    signal: AbortSignal,
  ) => Promise<readonly BrowserDerivative[]>;
  readonly readClientTelemetry?: () => DerivativeQueryTelemetry;
}

export interface DerivativeBatchQueryOptions {
  readonly generation?: number;
  readonly signal?: AbortSignal;
  readonly maxConcurrency?: number;
  readonly onProgress?: (outcome: DerivativeBatchItemOutcome, generation: number) => void;
}

const DEFAULT_BATCH_CONCURRENCY = 4;

function normalizeBatchConcurrency(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return DEFAULT_BATCH_CONCURRENCY;
  }
  return Math.max(1, Math.floor(value));
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

/**
 * Builds a root-qualified derivative target from an asset-library item shape so primary and
 * additional library roots remain distinct even when two roots contain identical bytes/ids.
 */
export function derivativeTargetFromLibraryItem(
  item: AssetLibraryItem | DerivativeLibraryItemLike,
  fallbackProjectId: string,
  options: { readonly visible?: boolean; readonly isAdditionalRoot?: boolean } = {},
): DerivativeTargetDescriptor {
  const root =
    item.source?.root ??
    ('libraryRoot' in item && typeof item.libraryRoot === 'string' ? item.libraryRoot : undefined);
  const normalizedRoot = root !== undefined && root.trim().length > 0 ? root.trim() : '';
  const itemKey =
    'derivatives' in item
      ? assetLibraryItemKey(item)
      : JSON.stringify([normalizedRoot.length > 0 ? normalizedRoot : null, item.asset.id]);
  const isAdditionalRoot =
    options.isAdditionalRoot ??
    ('additionalLibrary' in item && item.additionalLibrary === true);
  return {
    itemKey,
    projectId: item.asset.projectId || fallbackProjectId,
    assetId: item.asset.id,
    rootKey: normalizedRoot,
    isAdditionalRoot,
    ...(options.visible === undefined ? {} : { visible: options.visible }),
  };
}

function summarizeActiveJobProgress(activeJobs: readonly BrowserJob[]): number | undefined {
  const inProgress = activeJobs.filter(
    (job) => job.state === 'queued' || job.state === 'leased',
  );
  const candidates = inProgress.length > 0 ? inProgress : activeJobs;
  if (candidates.length === 0) return undefined;
  let total = 0;
  for (const job of candidates) {
    const pct = Number.isFinite(job.progress) ? Math.min(100, Math.max(0, job.progress)) : 0;
    total += pct;
  }
  return Math.round(total / candidates.length);
}

function combineSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController();
  const abortFrom = (source: AbortSignal): void => {
    if (!controller.signal.aborted) {
      controller.abort(source.reason);
    }
  };
  if (a?.aborted) {
    abortFrom(a);
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (b?.aborted) {
    abortFrom(b);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onA = a ? () => abortFrom(a) : undefined;
  const onB = b ? () => abortFrom(b) : undefined;
  if (a && onA) a.addEventListener('abort', onA, { once: true });
  if (b && onB) b.addEventListener('abort', onB, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      if (a && onA) a.removeEventListener('abort', onA);
      if (b && onB) b.removeEventListener('abort', onB);
    },
  };
}

export interface DerivativeJobBatcher {
  currentGeneration(): number;
  advanceGeneration(): number;
  cancelActive(): void;
  getCumulativeMetrics(): DerivativeBatchMetricsSnapshot;
  queryBatch(
    targets: readonly DerivativeTargetDescriptor[],
    options?: DerivativeBatchQueryOptions,
  ): Promise<DerivativeBatchRunResult>;
}

/**
 * Coordinates derivative resolution for large multi-root libraries without blanket N+1 assumptions:
 * - Independently measures per-asset iterations vs actual job-filtered IPC calls.
 * - Batches only active tracked jobs under bounded concurrency when the desktop client exposes
 *   `derivativesBatch`, preserving active job progress, cancellation, and stale-result rejection.
 * - Preserves browser derivative generation and additional-root preview resolution when running in
 *   browser mode or when a browser derivative generator is supplied.
 */
export function createDerivativeJobBatcher(
  options: DerivativeJobBatcherOptions,
): DerivativeJobBatcher {
  const mode: DerivativeExecutionMode =
    options.mode ?? (typeof options.client.derivativesBatch === 'function' ? 'desktop-tracked' : 'browser');
  const defaultConcurrency = normalizeBatchConcurrency(options.maxConcurrency);
  const readTelemetry = options.readClientTelemetry ?? getDerivativeQueryTelemetry;

  let generation = 0;
  let activeController: AbortController | undefined;

  let totalAssetIterations = 0;
  let totalAssetsWithTrackedJobs = 0;
  let totalActiveJobsMatched = 0;
  let totalActualIpcCalls = 0;
  let totalDedupedJobQueries = 0;
  let totalBrowserDerivativeCalls = 0;
  let totalAdditionalRootItemsResolved = 0;
  let totalCancelledBatches = 0;
  let totalStaleResultsDropped = 0;
  let peakInFlightRequests = 0;

  const snapshotCumulative = (
    deltaAssetIterations = 0,
    deltaActualIpc = 0,
    deltaDeduped = 0,
  ): DerivativeBatchMetricsSnapshot => ({
    mode,
    assetIterations: totalAssetIterations,
    assetsWithTrackedJobs: totalAssetsWithTrackedJobs,
    activeJobsMatched: totalActiveJobsMatched,
    actualIpcCalls: totalActualIpcCalls,
    dedupedJobQueries: totalDedupedJobQueries,
    browserDerivativeCalls: totalBrowserDerivativeCalls,
    additionalRootItemsResolved: totalAdditionalRootItemsResolved,
    cancelledBatches: totalCancelledBatches,
    staleResultsDropped: totalStaleResultsDropped,
    peakInFlightRequests,
    clientTelemetryDelta: {
      assetIterations: deltaAssetIterations,
      actualIpcCalls: deltaActualIpc,
      dedupedJobQueries: deltaDeduped,
    },
  });

  return {
    currentGeneration(): number {
      return generation;
    },
    advanceGeneration(): number {
      generation += 1;
      activeController?.abort(new DOMException('Superseded by newer generation', 'AbortError'));
      activeController = undefined;
      return generation;
    },
    cancelActive(): void {
      activeController?.abort(new DOMException('Derivative batch cancelled', 'AbortError'));
      activeController = undefined;
    },
    getCumulativeMetrics(): DerivativeBatchMetricsSnapshot {
      return snapshotCumulative();
    },
    async queryBatch(
      targets: readonly DerivativeTargetDescriptor[],
      queryOptions: DerivativeBatchQueryOptions = {},
    ): Promise<DerivativeBatchRunResult> {
      const requestedGen =
        queryOptions.generation !== undefined ? queryOptions.generation : generation + 1;
      const isAlreadyStale = requestedGen < generation;
      if (!isAlreadyStale && requestedGen > generation) {
        generation = requestedGen;
      }

      const maxConcurrency = normalizeBatchConcurrency(
        queryOptions.maxConcurrency ?? defaultConcurrency,
      );
      const batchController = new AbortController();
      if (!isAlreadyStale) {
        activeController?.abort(new DOMException('Superseded by newer batch', 'AbortError'));
        activeController = batchController;
      }
      const { signal, cleanup } = combineSignals(batchController.signal, queryOptions.signal);

      const telemetryBefore = readTelemetry();
      const runAssetIterations = targets.length;
      const runAdditionalRoots = targets.filter((t) => t.isAdditionalRoot).length;
      totalAssetIterations += runAssetIterations;

      // Prioritize visible items first while keeping deterministic order inside each partition.
      const orderedTargets = [...targets].sort((a, b) => {
        const av = a.visible === true ? 0 : 1;
        const bv = b.visible === true ? 0 : 1;
        return av - bv;
      });

      const byItemKey = new Map<string, DerivativeBatchItemOutcome>();
      let runAssetsWithTracked = 0;
      let runActiveJobsMatched = 0;
      let runBrowserCalls = 0;
      let runPeakInFlight = 0;
      let currentInFlight = 0;
      let cancelled = false;

      const buildRunMetrics = (staleDropped: number): DerivativeBatchMetricsSnapshot => {
        const telemetryAfter = readTelemetry();
        const deltaAssetIterations = Math.max(
          0,
          telemetryAfter.assetIterations - telemetryBefore.assetIterations,
        );
        const deltaActualIpc = Math.max(
          0,
          telemetryAfter.actualIpcCalls - telemetryBefore.actualIpcCalls,
        );
        const deltaDeduped = Math.max(
          0,
          telemetryAfter.dedupedJobQueries - telemetryBefore.dedupedJobQueries,
        );
        totalActualIpcCalls += deltaActualIpc;
        totalDedupedJobQueries += deltaDeduped;
        if (telemetryAfter.peakInFlightIpc > runPeakInFlight) {
          runPeakInFlight = telemetryAfter.peakInFlightIpc;
        }
        if (runPeakInFlight > peakInFlightRequests) {
          peakInFlightRequests = runPeakInFlight;
        }
        return {
          mode,
          assetIterations: runAssetIterations,
          assetsWithTrackedJobs: runAssetsWithTracked,
          activeJobsMatched: runActiveJobsMatched,
          actualIpcCalls: deltaActualIpc,
          dedupedJobQueries: deltaDeduped,
          browserDerivativeCalls: runBrowserCalls,
          additionalRootItemsResolved: runAdditionalRoots,
          cancelledBatches: cancelled ? 1 : 0,
          staleResultsDropped: staleDropped,
          peakInFlightRequests: runPeakInFlight,
          clientTelemetryDelta: {
            assetIterations: deltaAssetIterations,
            actualIpcCalls: deltaActualIpc,
            dedupedJobQueries: deltaDeduped,
          },
        };
      };

      try {
        if (signal.aborted) {
          cancelled = true;
          totalCancelledBatches += 1;
          return {
            generation: requestedGen,
            cancelled: true,
            stale: requestedGen < generation,
            applied: false,
            byItemKey,
            metrics: buildRunMetrics(0),
          };
        }

        if (mode === 'desktop-tracked' && typeof options.client.derivativesBatch === 'function') {
          const batchRequests: DerivativeBatchTargetRequest[] = orderedTargets.map((target) => ({
            itemKey: target.itemKey,
            projectId: target.projectId,
            assetId: target.assetId,
          }));
          const rawEntries = await options.client.derivativesBatch(batchRequests, {
            maxConcurrency,
            signal,
          });
          if (signal.aborted) {
            cancelled = true;
            totalCancelledBatches += 1;
            return {
              generation: requestedGen,
              cancelled: true,
              stale: requestedGen < generation,
              applied: false,
              byItemKey: new Map(),
              metrics: buildRunMetrics(0),
            };
          }
          if (requestedGen < generation) {
            totalStaleResultsDropped += 1;
            return {
              generation: requestedGen,
              cancelled: false,
              stale: true,
              applied: false,
              byItemKey: new Map(),
              metrics: buildRunMetrics(1),
            };
          }
          for (const target of orderedTargets) {
            const entry = rawEntries.get(target.itemKey) ?? { derivatives: [], activeJobs: [] };
            const hasTracked = entry.activeJobs.length > 0;
            if (hasTracked) {
              runAssetsWithTracked += 1;
              runActiveJobsMatched += entry.activeJobs.length;
            }
            const progressPercent = summarizeActiveJobProgress(entry.activeJobs);
            const outcome: DerivativeBatchItemOutcome = {
              itemKey: target.itemKey,
              projectId: target.projectId,
              assetId: target.assetId,
              rootKey: target.rootKey,
              isAdditionalRoot: target.isAdditionalRoot,
              derivatives: entry.derivatives,
              activeJobs: entry.activeJobs,
              ...(progressPercent === undefined ? {} : { progressPercent }),
              source: hasTracked ? 'tracked-job-ipc' : 'untracked-noop',
            };
            byItemKey.set(target.itemKey, outcome);
            queryOptions.onProgress?.(outcome, requestedGen);
          }
          totalAssetsWithTrackedJobs += runAssetsWithTracked;
          totalActiveJobsMatched += runActiveJobsMatched;
          totalAdditionalRootItemsResolved += runAdditionalRoots;
          return {
            generation: requestedGen,
            cancelled: false,
            stale: false,
            applied: true,
            byItemKey,
            metrics: buildRunMetrics(0),
          };
        }

        // Browser derivative path (preserved for non-desktop & browser-generated derivatives).
        let nextIndex = 0;
        const limit = Math.min(maxConcurrency, Math.max(1, orderedTargets.length));
        const worker = async (): Promise<void> => {
          while (nextIndex < orderedTargets.length) {
            if (signal.aborted) {
              throw new DOMException('Derivative batch cancelled', 'AbortError');
            }
            const target = orderedTargets[nextIndex];
            nextIndex += 1;
            if (target === undefined) continue;
            currentInFlight += 1;
            if (currentInFlight > runPeakInFlight) runPeakInFlight = currentInFlight;
            try {
              runBrowserCalls += 1;
              const derivatives = options.generateBrowserDerivative
                ? await options.generateBrowserDerivative(target, signal)
                : await options.client.derivatives(target.projectId, target.assetId);
              if (signal.aborted || requestedGen < generation) continue;
              const outcome: DerivativeBatchItemOutcome = {
                itemKey: target.itemKey,
                projectId: target.projectId,
                assetId: target.assetId,
                rootKey: target.rootKey,
                isAdditionalRoot: target.isAdditionalRoot,
                derivatives,
                activeJobs: [],
                source: 'browser-derivative',
              };
              byItemKey.set(target.itemKey, outcome);
              queryOptions.onProgress?.(outcome, requestedGen);
            } finally {
              currentInFlight = Math.max(0, currentInFlight - 1);
            }
          }
        };
        await Promise.all(Array.from({ length: limit }, () => worker()));

        totalBrowserDerivativeCalls += runBrowserCalls;
        if (signal.aborted) {
          cancelled = true;
          totalCancelledBatches += 1;
          return {
            generation: requestedGen,
            cancelled: true,
            stale: requestedGen < generation,
            applied: false,
            byItemKey: new Map(),
            metrics: buildRunMetrics(0),
          };
        }
        if (requestedGen < generation) {
          totalStaleResultsDropped += 1;
          return {
            generation: requestedGen,
            cancelled: false,
            stale: true,
            applied: false,
            byItemKey: new Map(),
            metrics: buildRunMetrics(1),
          };
        }
        totalAdditionalRootItemsResolved += runAdditionalRoots;
        return {
          generation: requestedGen,
          cancelled: false,
          stale: false,
          applied: true,
          byItemKey,
          metrics: buildRunMetrics(0),
        };
      } catch (error) {
        if (isAbortError(error) || signal.aborted) {
          cancelled = true;
          totalCancelledBatches += 1;
          totalBrowserDerivativeCalls += runBrowserCalls;
          return {
            generation: requestedGen,
            cancelled: true,
            stale: requestedGen < generation,
            applied: false,
            byItemKey: new Map(),
            metrics: buildRunMetrics(0),
          };
        }
        throw error;
      } finally {
        cleanup();
        if (activeController === batchController) {
          activeController = undefined;
        }
      }
    },
  };
}
