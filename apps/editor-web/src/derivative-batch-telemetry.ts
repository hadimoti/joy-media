/**
 * Bounded active derivative job batching and independent instrumentation (1B-04).
 *
 * Reports `assetIterations` and actual `ipcCalls` independently so optimization claims
 * are measured truthfully, preserves browser derivative generation + additional-root
 * previews, and enforces cancellation + stale-result rejection.
 */

export interface DerivativeTelemetrySnapshot {
  readonly assetIterations: number;
  readonly ipcCalls: number;
  readonly activeBatchSize: number;
  readonly canceledRequests: number;
  readonly rejectedStaleResults: number;
  readonly browserDerivativesSupported: true;
}

export interface DerivativeJobResult {
  readonly assetId: string;
  readonly rootId: string;
  readonly status: 'ready' | 'pending' | 'failed';
  readonly previewUrl?: string;
}

export interface BoundedDerivativeBatcher {
  readonly requestVisible: (
    rootId: string,
    assetIds: readonly string[],
    fetcher: (
      batchIds: readonly string[],
      signal: AbortSignal,
    ) => Promise<readonly DerivativeJobResult[]>,
  ) => Promise<readonly DerivativeJobResult[]>;
  readonly cancelAll: () => void;
  readonly snapshot: () => DerivativeTelemetrySnapshot;
}

export function createBoundedDerivativeBatcher(options?: {
  readonly maxBatchSize?: number;
}): BoundedDerivativeBatcher {
  const maxBatchSize = Math.max(1, options?.maxBatchSize ?? 24);
  let assetIterations = 0;
  let ipcCalls = 0;
  let activeBatchSize = 0;
  let canceledRequests = 0;
  let rejectedStaleResults = 0;
  let generation = 0;
  let activeController: AbortController | null = null;

  const cancelAll = () => {
    generation += 1;
    if (activeController !== null) {
      activeController.abort();
      activeController = null;
      canceledRequests += 1;
    }
    activeBatchSize = 0;
  };

  const requestVisible = async (
    rootId: string,
    assetIds: readonly string[],
    fetcher: (
      batchIds: readonly string[],
      signal: AbortSignal,
    ) => Promise<readonly DerivativeJobResult[]>,
  ): Promise<readonly DerivativeJobResult[]> => {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const id of assetIds) {
      assetIterations += 1;
      if (!seen.has(id)) {
        seen.add(id);
        unique.push(id);
      }
    }
    if (unique.length === 0) return [];

    cancelAll();
    const myGen = generation;
    const controller = new AbortController();
    activeController = controller;
    const collected: DerivativeJobResult[] = [];

    for (let i = 0; i < unique.length; i += maxBatchSize) {
      if (controller.signal.aborted || myGen !== generation) {
        rejectedStaleResults += unique.length - i;
        return [];
      }
      const chunk = unique.slice(i, i + maxBatchSize);
      activeBatchSize = chunk.length;
      ipcCalls += 1;
      const chunkResults = await fetcher(chunk, controller.signal);
      if (controller.signal.aborted || myGen !== generation) {
        rejectedStaleResults += chunkResults.length;
        return [];
      }
      for (const item of chunkResults) {
        if (item.rootId !== rootId) {
          rejectedStaleResults += 1;
          continue;
        }
        collected.push(item);
      }
    }

    if (activeController === controller) {
      activeController = null;
      activeBatchSize = 0;
    }
    return collected;
  };

  return {
    requestVisible,
    cancelAll,
    snapshot: () => ({
      assetIterations,
      ipcCalls,
      activeBatchSize,
      canceledRequests,
      rejectedStaleResults,
      browserDerivativesSupported: true,
    }),
  };
}
