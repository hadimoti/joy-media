import type { BrowserDerivative } from './control-plane-client.js';
import {
  createDerivativeJobBatcher,
  derivativeTargetFromLibraryItem,
  type DerivativeBatchClientLike,
  type DerivativeBatchItemOutcome,
  type DerivativeBatchMetricsSnapshot,
  type DerivativeBatchRunResult,
  type DerivativeExecutionMode,
  type DerivativeLibraryItemLike,
  type DerivativeTargetDescriptor,
} from './derivative-job-batcher.js';
import type { DerivativeQueryTelemetry } from './local-media-client.js';

export {
  createDerivativeJobBatcher,
  derivativeTargetFromLibraryItem,
  type DerivativeBatchClientLike,
  type DerivativeBatchItemOutcome,
  type DerivativeBatchMetricsSnapshot,
  type DerivativeBatchRunResult,
  type DerivativeExecutionMode,
  type DerivativeLibraryItemLike,
  type DerivativeTargetDescriptor,
};

export interface PerLayerDerivativeRequestCounts {
  readonly mode: DerivativeExecutionMode;
  /** Total library asset entries inspected across refreshes (never conflated with IPC calls). */
  readonly assetIterations: number;
  /** Visible viewport items prioritized ahead of offscreen items. */
  readonly visibleAssetsScanned: number;
  /** Subset of assets with active tracked derivative jobs. */
  readonly assetsWithTrackedJobs: number;
  /** Actual job-filtered desktop IPC calls dispatched. */
  readonly actualDesktopIpcCalls: number;
  /** Browser-mode derivative evaluations (preserved without desktop IPC). */
  readonly browserDerivativeCalls: number;
  /** Additional-root previews resolved with root-qualified identity keys. */
  readonly additionalRootItemsResolved: number;
  readonly dedupedJobQueries: number;
  readonly cancelledBatches: number;
  readonly cancelledActiveJobs: number;
  readonly staleResultsDropped: number;
  readonly peakInFlightRequests: number;
}

export interface MediaDerivativeCancelOutcome {
  readonly jobId: string;
  readonly cancelled: boolean;
  readonly status: 'cancelled' | 'unavailable' | 'already-settled';
}

export interface MediaDerivativeClientLike extends DerivativeBatchClientLike {
  readonly cancelJob?: (jobId: string) => Promise<{ readonly cancelled: boolean }>;
}

export interface MediaDerivativeCoordinatorOptions {
  readonly client: MediaDerivativeClientLike;
  readonly mode?: DerivativeExecutionMode;
  readonly maxConcurrency?: number;
  readonly generateBrowserDerivative?: (
    target: DerivativeTargetDescriptor,
    signal: AbortSignal,
  ) => Promise<readonly BrowserDerivative[]>;
  readonly readClientTelemetry?: () => DerivativeQueryTelemetry;
}

export interface MediaLibraryDerivativeCoordinator {
  currentGeneration(): number;
  advanceGeneration(): number;
  cancelActiveBatch(): void;
  cancelTrackedJob(jobId: string): Promise<MediaDerivativeCancelOutcome>;
  resolveLibraryItems(params: {
    readonly items: readonly DerivativeLibraryItemLike[];
    readonly fallbackProjectId: string;
    readonly visibleItemKeys?: ReadonlySet<string>;
    readonly signal?: AbortSignal;
    readonly onProgress?: (outcome: DerivativeBatchItemOutcome, generation: number) => void;
  }): Promise<DerivativeBatchRunResult & { readonly perLayerCounts: PerLayerDerivativeRequestCounts }>;
  getPerLayerCounts(): PerLayerDerivativeRequestCounts;
}

/**
 * Per-library derivative resolution coordinator (`1B-04`).
 *
 * - Separates per-asset loop iterations from actual job-filtered desktop IPC calls so
 *   untracked assets never trigger blanket N+1 IPC and instrumentation remains truthful.
 * - Schedules visible previews ahead of offscreen items under bounded active-job concurrency.
 * - Supports individual active-job cancellation, scroll-driven batch cancellation, and
 *   generation-gated stale-result rejection.
 * - Preserves browser derivative generation and distinct additional-root preview resolution.
 */
export function createMediaLibraryDerivativeCoordinator(
  options: MediaDerivativeCoordinatorOptions,
): MediaLibraryDerivativeCoordinator {
  const batcher = createDerivativeJobBatcher({
    client: options.client,
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.maxConcurrency === undefined ? {} : { maxConcurrency: options.maxConcurrency }),
    ...(options.generateBrowserDerivative === undefined
      ? {}
      : { generateBrowserDerivative: options.generateBrowserDerivative }),
    ...(options.readClientTelemetry === undefined
      ? {}
      : { readClientTelemetry: options.readClientTelemetry }),
  });

  let totalVisibleScanned = 0;
  let totalCancelledActiveJobs = 0;
  const cancelledJobIds = new Set<string>();

  const toPerLayerCounts = (
    metrics: DerivativeBatchMetricsSnapshot,
    visibleScanned: number,
  ): PerLayerDerivativeRequestCounts =>
    Object.freeze({
      mode: metrics.mode,
      assetIterations: metrics.assetIterations,
      visibleAssetsScanned: visibleScanned,
      assetsWithTrackedJobs: metrics.assetsWithTrackedJobs,
      actualDesktopIpcCalls: metrics.actualIpcCalls,
      browserDerivativeCalls: metrics.browserDerivativeCalls,
      additionalRootItemsResolved: metrics.additionalRootItemsResolved,
      dedupedJobQueries: metrics.dedupedJobQueries,
      cancelledBatches: metrics.cancelledBatches,
      cancelledActiveJobs: totalCancelledActiveJobs,
      staleResultsDropped: metrics.staleResultsDropped,
      peakInFlightRequests: metrics.peakInFlightRequests,
    });

  return {
    currentGeneration() {
      return batcher.currentGeneration();
    },
    advanceGeneration() {
      return batcher.advanceGeneration();
    },
    cancelActiveBatch() {
      batcher.cancelActive();
    },
    async cancelTrackedJob(jobId: string): Promise<MediaDerivativeCancelOutcome> {
      if (cancelledJobIds.has(jobId)) {
        return Object.freeze({ jobId, cancelled: false, status: 'already-settled' as const });
      }
      if (typeof options.client.cancelJob !== 'function') {
        return Object.freeze({ jobId, cancelled: false, status: 'unavailable' as const });
      }
      const outcome = await options.client.cancelJob(jobId);
      if (outcome.cancelled) {
        cancelledJobIds.add(jobId);
        totalCancelledActiveJobs += 1;
        return Object.freeze({ jobId, cancelled: true, status: 'cancelled' as const });
      }
      return Object.freeze({ jobId, cancelled: false, status: 'already-settled' as const });
    },
    async resolveLibraryItems({
      items,
      fallbackProjectId,
      visibleItemKeys,
      signal,
      onProgress,
    }) {
      const targets = items.map((item) => {
        const base = derivativeTargetFromLibraryItem(item, fallbackProjectId);
        const visible = visibleItemKeys === undefined ? undefined : visibleItemKeys.has(base.itemKey);
        return visible === undefined ? base : { ...base, visible };
      });
      const visibleCount = targets.filter((target) => target.visible === true).length;
      totalVisibleScanned += visibleCount;
      const result = await batcher.queryBatch(targets, {
        ...(signal === undefined ? {} : { signal }),
        ...(onProgress === undefined ? {} : { onProgress }),
      });
      return {
        ...result,
        perLayerCounts: toPerLayerCounts(result.metrics, visibleCount),
      };
    },
    getPerLayerCounts() {
      return toPerLayerCounts(batcher.getCumulativeMetrics(), totalVisibleScanned);
    },
  };
}
