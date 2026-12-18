import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserDerivative } from './control-plane-client.js';
import {
  createMediaLibraryDerivativeCoordinator,
  derivativeTargetFromLibraryItem,
} from './media-derivative-batch.js';
import {
  BrowserControlPlaneClient,
  resetDerivativeQueryTelemetry,
  type DesktopMediaBridge,
} from './local-media-client.js';

describe('media-derivative-batch (1B-04)', () => {
  beforeEach(() => {
    resetDerivativeQueryTelemetry();
  });

  it('reports per-layer asset iterations vs actual desktop IPC, prioritizes visible previews, and cancels an active job cleanly', async () => {
    const cancelledOnHost: string[] = [];
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === 'desktop.media.mask.run') {
        const refId = (payload as { readonly refId: string }).refId;
        return { jobId: `job-${refId}` };
      }
      if (channel === 'desktop.media.job.status') {
        const jobId = (payload as { readonly jobId: string }).jobId;
        return {
          id: jobId,
          jobType: 'mask.video',
          status: cancelledOnHost.includes(jobId) ? 'cancelled' : 'running',
          progress: cancelledOnHost.includes(jobId) ? 0 : 48,
          cancelRequested: cancelledOnHost.includes(jobId),
        };
      }
      return {};
    });

    const baseClient = new BrowserControlPlaneClient({ invoke } as DesktopMediaBridge);
    const projectId = 'proj-large-lib';

    // Track only 3 active jobs inside a 1,000-asset multi-root library.
    await baseClient.enqueueMask(projectId, 'ed-1', 'mask.video', 'asset-0002', {
      mode: 'subject',
    });
    await baseClient.enqueueMask(projectId, 'ed-2', 'mask.video', 'asset-0250', {
      mode: 'subject',
    });
    await baseClient.enqueueMask(projectId, 'ed-3', 'mask.video', 'asset-0999', {
      mode: 'subject',
    });

    const items = Array.from({ length: 1000 }, (_, i) => ({
      asset: { id: `asset-${String(i).padStart(4, '0')}`, projectId },
      libraryRoot: i % 5 === 0 ? 'D:\\AdditionalRoot' : 'C:\\PrimaryLibrary',
      additionalLibrary: i % 5 === 0,
    }));

    const visibleKeys = new Set(
      items.slice(0, 24).map((item) => derivativeTargetFromLibraryItem(item, projectId).itemKey),
    );

    const coordinator = createMediaLibraryDerivativeCoordinator({
      client: {
        derivatives: baseClient.derivatives.bind(baseClient),
        derivativesBatch: baseClient.derivativesBatch.bind(baseClient),
        trackedDerivativeJobCount: baseClient.trackedDerivativeJobCount.bind(baseClient),
        cancelJob: async (jobId) => {
          cancelledOnHost.push(jobId);
          return { cancelled: true };
        },
      },
      maxConcurrency: 2,
    });

    const first = await coordinator.resolveLibraryItems({
      items,
      fallbackProjectId: projectId,
      visibleItemKeys: visibleKeys,
    });

    expect(first.applied).toBe(true);
    // Exact per-layer instrumentation: 1,000 asset iterations != 1,000 IPC calls (only 3 tracked IPC calls!).
    expect(first.perLayerCounts.assetIterations).toBe(1000);
    expect(first.perLayerCounts.visibleAssetsScanned).toBe(24);
    expect(first.perLayerCounts.assetsWithTrackedJobs).toBe(3);
    expect(first.perLayerCounts.actualDesktopIpcCalls).toBe(3);
    expect(first.perLayerCounts.additionalRootItemsResolved).toBe(200);
    expect(first.perLayerCounts.peakInFlightRequests).toBeLessThanOrEqual(2);

    // Cancel an individual active job and confirm idempotent second cancel + cumulative metrics.
    const cancel1 = await coordinator.cancelTrackedJob('job-asset-0002');
    expect(cancel1).toEqual({ jobId: 'job-asset-0002', cancelled: true, status: 'cancelled' });
    const cancel2 = await coordinator.cancelTrackedJob('job-asset-0002');
    expect(cancel2).toEqual({
      jobId: 'job-asset-0002',
      cancelled: false,
      status: 'already-settled',
    });
    expect(coordinator.getPerLayerCounts().cancelledActiveJobs).toBe(1);
  });

  it('keeps browser derivative generation and additional-root previews functional without desktop IPC', async () => {
    const generatedFor: string[] = [];
    const coordinator = createMediaLibraryDerivativeCoordinator({
      client: {
        derivatives: vi.fn(async () => [] as readonly BrowserDerivative[]),
      },
      mode: 'browser',
      maxConcurrency: 2,
      generateBrowserDerivative: async (target) => {
        generatedFor.push(`${target.rootKey}:${target.assetId}`);
        return [
          {
            id: `web-${target.assetId}-${target.isAdditionalRoot ? 'extra' : 'primary'}`,
            projectId: target.projectId,
            assetId: target.assetId,
            kind: 'proxy',
            profile: 'browser-thumb',
            sha256: 'f'.repeat(64),
            bytes: 1024,
            descriptor: { mimeType: 'image/webp' },
            availability: 'available-local',
            verifiedAt: 1700000000000,
          },
        ];
      },
    });

    const items = [
      {
        asset: { id: 'same-id', projectId: 'proj-web' },
        libraryRoot: 'C:\\Primary',
        additionalLibrary: false,
      },
      {
        asset: { id: 'same-id', projectId: 'proj-web' },
        libraryRoot: 'E:\\External',
        additionalLibrary: true,
      },
    ];
    const run = await coordinator.resolveLibraryItems({
      items,
      fallbackProjectId: 'proj-web',
    });

    expect(run.applied).toBe(true);
    expect(run.byItemKey.size).toBe(2);
    expect(run.perLayerCounts.mode).toBe('browser');
    expect(run.perLayerCounts.actualDesktopIpcCalls).toBe(0);
    expect(run.perLayerCounts.browserDerivativeCalls).toBe(2);
    expect(run.perLayerCounts.additionalRootItemsResolved).toBe(1);
    expect(generatedFor).toEqual(['C:\\Primary:same-id', 'E:\\External:same-id']);
  });
});
