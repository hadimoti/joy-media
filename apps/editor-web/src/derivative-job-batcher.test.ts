import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserDerivative } from './control-plane-client.js';
import {
  createDerivativeJobBatcher,
  derivativeTargetFromLibraryItem,
  type DerivativeTargetDescriptor,
} from './derivative-job-batcher.js';
import {
  BrowserControlPlaneClient,
  getDerivativeQueryTelemetry,
  resetDerivativeQueryTelemetry,
  type DesktopMediaBridge,
} from './local-media-client.js';

function makeLibraryItem(
  assetId: string,
  projectId: string,
  libraryRoot: string,
  additionalLibrary = false,
) {
  return {
    asset: { id: assetId, projectId, sha256: 'a'.repeat(64) },
    libraryRoot,
    additionalLibrary,
  };
}

describe('1B-04: Measure and batch active derivative jobs without removing browser support', () => {
  beforeEach(() => {
    resetDerivativeQueryTelemetry();
  });

  it('measures asset iterations and actual job-filtered IPC independently with zero IPC for untracked assets', async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === 'desktop.media.mask.run') {
        const refId = (payload as { readonly refId: string }).refId;
        return { jobId: `desktop-job-for-${refId}` };
      }
      if (channel === 'desktop.media.job.status') {
        const jobId = (payload as { readonly jobId: string }).jobId;
        return {
          id: jobId,
          jobType: 'mask.video',
          status: 'done',
          progress: 100,
          cancelRequested: false,
          derivative: { sha256: 'b'.repeat(64), bytes: 4096, mimeType: 'video/webm' },
        };
      }
      return {};
    });
    const client = new BrowserControlPlaneClient({ invoke } as DesktopMediaBridge);
    const projectId = 'proj-1b04-measure';

    // Only 2 assets out of 500 have active tracked derivative jobs.
    await client.enqueueMask(projectId, 'editor-1b04-1', 'mask.video', 'asset-007', {
      mode: 'subject',
    });
    await client.enqueueMask(projectId, 'editor-1b04-2', 'mask.video', 'asset-312', {
      mode: 'subject',
    });

    const targets: DerivativeTargetDescriptor[] = Array.from({ length: 500 }, (_, index) => {
      const id = `asset-${String(index).padStart(3, '0')}`;
      return derivativeTargetFromLibraryItem(
        makeLibraryItem(id, projectId, 'C:\\Media\\Primary'),
        projectId,
      );
    });

    const batcher = createDerivativeJobBatcher({ client, maxConcurrency: 2 });
    const result = await batcher.queryBatch(targets);

    expect(result.applied).toBe(true);
    expect(result.cancelled).toBe(false);
    expect(result.stale).toBe(false);

    // Instrumentation proves 500 asset iterations != 500 IPC calls: only 2 job-filtered IPC calls fired.
    expect(result.metrics.assetIterations).toBe(500);
    expect(result.metrics.assetsWithTrackedJobs).toBe(2);
    expect(result.metrics.activeJobsMatched).toBe(2);
    expect(result.metrics.actualIpcCalls).toBe(2);
    expect(result.metrics.clientTelemetryDelta).toEqual({
      assetIterations: 500,
      actualIpcCalls: 2,
      dedupedJobQueries: 0,
    });

    const statusCalls = invoke.mock.calls.filter(
      ([channel]) => channel === 'desktop.media.job.status',
    );
    expect(statusCalls).toHaveLength(2);

    const trackedOutcome = result.byItemKey.get(targets[7]!.itemKey);
    expect(trackedOutcome?.source).toBe('tracked-job-ipc');
    expect(trackedOutcome?.derivatives).toHaveLength(1);
    expect(trackedOutcome?.activeJobs).toHaveLength(1);
    expect(trackedOutcome?.progressPercent).toBe(100);

    const untrackedOutcome = result.byItemKey.get(targets[0]!.itemKey);
    expect(untrackedOutcome?.source).toBe('untracked-noop');
    expect(untrackedOutcome?.derivatives).toEqual([]);
    expect(untrackedOutcome?.activeJobs).toEqual([]);
  });

  it('bounds active-job concurrency, preserves job progress, cancels cleanly, and drops stale results', async () => {
    let inFlight = 0;
    let observedMaxInFlight = 0;
    const resolvers = new Map<string, () => void>();

    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === 'desktop.media.mask.run') {
        const refId = (payload as { readonly refId: string }).refId;
        return { jobId: `desktop-bounded-${refId}` };
      }
      if (channel === 'desktop.media.job.status') {
        const jobId = (payload as { readonly jobId: string }).jobId;
        inFlight += 1;
        if (inFlight > observedMaxInFlight) observedMaxInFlight = inFlight;
        await new Promise<void>((resolve) => {
          resolvers.set(jobId, resolve);
        });
        inFlight -= 1;
        return {
          id: jobId,
          jobType: 'mask.video',
          status: 'running',
          progress: 64,
          cancelRequested: false,
        };
      }
      return {};
    });

    const client = new BrowserControlPlaneClient({ invoke } as DesktopMediaBridge);
    const projectId = 'proj-1b04-bounded';
    const targets: DerivativeTargetDescriptor[] = [];

    for (let i = 0; i < 6; i += 1) {
      const assetId = `bounded-asset-${i}`;
      await client.enqueueMask(projectId, `editor-bounded-${i}`, 'mask.video', assetId, {
        mode: 'subject',
      });
      targets.push(
        derivativeTargetFromLibraryItem(
          makeLibraryItem(assetId, projectId, 'C:\\Media\\Primary'),
          projectId,
          { visible: i < 3 },
        ),
      );
    }

    const batcher = createDerivativeJobBatcher({ client, maxConcurrency: 2 });
    let completed: Awaited<ReturnType<typeof batcher.queryBatch>> | undefined;
    const pendingRun = batcher.queryBatch(targets, { maxConcurrency: 2 }).then((res) => {
      completed = res;
      return res;
    });

    // Wait for the first wave of bounded workers to dispatch.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(observedMaxInFlight).toBeLessThanOrEqual(2);
    expect(resolvers.size).toBe(2);

    // Drain all 6 jobs two at a time while checking bound holds throughout.
    while (completed === undefined) {
      expect(observedMaxInFlight).toBeLessThanOrEqual(2);
      if (resolvers.size > 0) {
        const nextEntries = [...resolvers.entries()];
        resolvers.clear();
        for (const [, release] of nextEntries) {
          release();
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    await pendingRun;
    expect(completed.applied).toBe(true);
    expect(observedMaxInFlight).toBe(2);
    expect(completed.metrics.actualIpcCalls).toBe(6);
    expect(completed.metrics.peakInFlightRequests).toBeLessThanOrEqual(2);

    // Visible preview keeps active job progress metadata.
    const visibleOutcome = completed.byItemKey.get(targets[0]!.itemKey);
    expect(visibleOutcome?.progressPercent).toBe(64);
    expect(visibleOutcome?.activeJobs[0]).toMatchObject({
      state: 'leased',
      progress: 64,
      cancelRequested: false,
    });

    // Cancellation: start a second batch and abort it while in flight.
    const abortController = new AbortController();
    const cancelledRunPromise = batcher.queryBatch(targets, {
      maxConcurrency: 2,
      signal: abortController.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    abortController.abort();
    const cancelledRun = await cancelledRunPromise;
    expect(cancelledRun.cancelled).toBe(true);
    expect(cancelledRun.applied).toBe(false);
    expect(cancelledRun.byItemKey.size).toBe(0);

    // Release any leftover in-flight desktop status promises.
    for (const [, release] of resolvers) release();
    resolvers.clear();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Stale-result rejection: start gen N, then advance generation to N+1 before N settles.
    const staleGen = batcher.advanceGeneration();
    const stalePromise = batcher.queryBatch([targets[0]!], { generation: staleGen });
    await new Promise((resolve) => setTimeout(resolve, 0));
    batcher.advanceGeneration();
    for (const [, release] of resolvers) release();
    resolvers.clear();
    const staleResult = await stalePromise;
    expect(staleResult.applied).toBe(false);
    expect(staleResult.stale || staleResult.cancelled).toBe(true);
    expect(staleResult.byItemKey.size).toBe(0);
  });

  it('preserves browser derivative generation and distinct additional-root previews', async () => {
    const projectId = 'proj-1b04-browser';
    const primaryTarget = derivativeTargetFromLibraryItem(
      makeLibraryItem('shared-asset-sha', projectId, 'C:\\Media\\Primary', false),
      projectId,
      { visible: true },
    );
    const additionalRootTarget = derivativeTargetFromLibraryItem(
      makeLibraryItem('shared-asset-sha', projectId, 'D:\\External\\B-Roll', true),
      projectId,
      { visible: true },
    );

    // Root-qualified keys keep primary and additional-root previews distinct even with identical assetId.
    expect(primaryTarget.itemKey).not.toBe(additionalRootTarget.itemKey);

    const browserClient = {
      derivatives: vi.fn(async () => [] as readonly BrowserDerivative[]),
    };
    const generateBrowserDerivative = vi.fn(
      async (target: DerivativeTargetDescriptor): Promise<readonly BrowserDerivative[]> => [
        {
          id: `browser-deriv-${target.isAdditionalRoot ? 'extra' : 'primary'}`,
          projectId: target.projectId,
          assetId: target.assetId,
          kind: 'proxy',
          profile: target.isAdditionalRoot ? 'additional-root-preview' : 'primary-preview',
          sha256: 'e'.repeat(64),
          bytes: target.isAdditionalRoot ? 2048 : 1024,
          descriptor: { mimeType: 'image/webp' },
          availability: 'available-local',
          verifiedAt: 1700000000000,
        },
      ],
    );

    const batcher = createDerivativeJobBatcher({
      client: browserClient,
      mode: 'browser',
      maxConcurrency: 2,
      generateBrowserDerivative,
    });

    const result = await batcher.queryBatch([primaryTarget, additionalRootTarget]);
    expect(result.applied).toBe(true);
    expect(result.metrics.mode).toBe('browser');
    expect(result.metrics.browserDerivativeCalls).toBe(2);
    expect(result.metrics.additionalRootItemsResolved).toBe(1);
    expect(result.metrics.actualIpcCalls).toBe(0);

    const primaryOutcome = result.byItemKey.get(primaryTarget.itemKey);
    const additionalOutcome = result.byItemKey.get(additionalRootTarget.itemKey);
    expect(primaryOutcome?.source).toBe('browser-derivative');
    expect(primaryOutcome?.derivatives[0]?.profile).toBe('primary-preview');
    expect(additionalOutcome?.source).toBe('browser-derivative');
    expect(additionalOutcome?.isAdditionalRoot).toBe(true);
    expect(additionalOutcome?.derivatives[0]?.profile).toBe('additional-root-preview');

    // Backward-compatible direct client.derivatives() instrumentation also separates iterations from IPC.
    const bridgeInvoke = vi.fn(async () => ({}));
    const desktopClient = new BrowserControlPlaneClient({ invoke: bridgeInvoke });
    resetDerivativeQueryTelemetry();
    const empty = await desktopClient.derivatives('proj-untracked', 'no-job-asset');
    expect(empty).toEqual([]);
    const telemetry = getDerivativeQueryTelemetry();
    expect(telemetry.assetIterations).toBe(1);
    expect(telemetry.actualIpcCalls).toBe(0);
    expect(bridgeInvoke).not.toHaveBeenCalled();
  });
});
