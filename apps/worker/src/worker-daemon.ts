import { setTimeout as sleep } from 'node:timers/promises';
import {
  WorkerSessionExpiredError,
  type WorkerControlPlaneClient,
} from './control-plane-client.js';
import type { WorkerDerivativeReceipt, WorkerRuntime } from './runtime.js';
import type { GpuPreviewHost } from './gpu-preview-host.js';

export class WorkerDaemon {
  constructor(
    private readonly client: WorkerControlPlaneClient,
    private readonly runtime: WorkerRuntime,
    private readonly gpuPreviewHost?: GpuPreviewHost,
  ) {}

  /** Polls from the local machine; the VPS never opens a connection to it. */
  async run(options: {
    readonly pollIntervalMs?: number;
    /** Idle GPU preview polling is deliberately slower than job polling. */
    readonly gpuPreviewPollIntervalMs?: number;
    readonly heartbeatIntervalMs?: number;
    readonly stopped: () => boolean;
  }): Promise<void> {
    const pollIntervalMs = options.pollIntervalMs ?? 1_000;
    const gpuPreviewPollIntervalMs = Math.max(40, options.gpuPreviewPollIntervalMs ?? 1_000);
    let gpuPreviewError: WorkerSessionExpiredError | undefined;
    if (this.gpuPreviewHost !== undefined)
      void this.runGpuPreviewLoop(options.stopped, gpuPreviewPollIntervalMs).catch(
        (error: unknown) => {
          if (error instanceof WorkerSessionExpiredError) {
            gpuPreviewError = error;
            return;
          }
          this.runtime.log.write(
            `GPU preview loop stopped: ${error instanceof Error ? error.message.slice(0, 180) : 'unknown error'}`,
          );
        },
      );
    await this.client.hello(
      this.runtime.hello(process.platform, process.arch).capabilities,
      this.runtime.localAssetIds(),
    );
    if (gpuPreviewError !== undefined) throw gpuPreviewError;
    let lastHelloAt = Date.now();
    let leasedJobId: string | undefined;
    let leasedJobToken: string | undefined;
    while (!options.stopped()) {
      if (gpuPreviewError !== undefined) throw gpuPreviewError;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let heartbeatStopped = false;
      let cancelRequested = false;
      let speechDerivative: WorkerDerivativeReceipt | undefined;
      // Heartbeats end before any terminal report (complete or fail). Once a job is finishing, a
      // heartbeat could only get LEASE_INVALID from the control plane and log a spurious error.
      const stopHeartbeat = (): void => {
        heartbeatStopped = true;
        if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      };
      try {
        if (Date.now() - lastHelloAt >= 15_000) {
          await this.client.hello(
            this.runtime.hello(process.platform, process.arch).capabilities,
            this.runtime.localAssetIds(),
          );
          lastHelloAt = Date.now();
        }
        const job = await this.client.lease();
        if (job === undefined) {
          await sleep(pollIntervalMs);
          continue;
        }
        leasedJobId = job.id;
        leasedJobToken = job.leaseToken;
        let currentProgress = 0;
        let heartbeatInFlight = false;
        const sendHeartbeat = async (): Promise<void> => {
          if (heartbeatStopped || heartbeatInFlight) return;
          heartbeatInFlight = true;
          try {
            const heartbeat = await this.client.heartbeat(job.id, currentProgress, job.leaseToken);
            cancelRequested ||= heartbeat.cancelRequested;
          } finally {
            heartbeatInFlight = false;
          }
        };
        heartbeatTimer = setInterval(() => {
          void sendHeartbeat().catch((error: unknown) => {
            this.runtime.log.write(
              `heartbeat failed: ${error instanceof Error ? error.message.slice(0, 180) : 'unknown error'}`,
            );
          });
        }, options.heartbeatIntervalMs ?? 10_000);
        const result = await this.runtime.run(job, {
          cancelled: () => options.stopped() || cancelRequested || gpuPreviewError !== undefined,
          progress: async (progress) => {
            currentProgress = progress;
            await sendHeartbeat();
          },
        });
        if (
          result.state === 'completed' &&
          (result.result.kind === 'speech.transcribe' || result.result.kind === 'speech.synthesize')
        ) {
          speechDerivative = result.result;
        }
        if (gpuPreviewError !== undefined) throw gpuPreviewError;
        const reportCanceled = async (): Promise<void> => {
          stopHeartbeat();
          await this.client.fail(job.id, 'canceled', job.leaseToken);
        };
        // A cancel never reaches upload or complete: the control plane rejects completion of a
        // canceled job, which would mark it FAILED instead of CANCELED.
        if (result.state !== 'completed' || cancelRequested) {
          try {
            await reportCanceled();
          } finally {
            if (speechDerivative !== undefined) this.runtime.removeDerivative(speechDerivative);
          }
        } else {
          // Upload verified bytes for browser-consumable derivatives. Fixture and
          // provider receipts remain Worker-local until their own contracts land.
          if (
            result.result.kind === 'asset.thumbnail' ||
            result.result.kind === 'render.export' ||
            result.result.kind === 'audio.ml-denoise' ||
            result.result.kind === 'mask.image' ||
            result.result.kind === 'mask.video' ||
            result.result.kind === 'upscale.image' ||
            result.result.kind === 'upscale.video' ||
            result.result.kind === 'speech.transcribe' ||
            result.result.kind === 'speech.synthesize' ||
            result.result.kind === 'scene.reconstructFromImage'
          ) {
            // An export is sent from its file; the other derivatives are small enough to send as bytes.
            const body =
              result.result.kind === 'render.export'
                ? await this.runtime.derivativeFile(result.result)
                : this.runtime.readDerivative(result.result);
            await this.client.uploadDerivative(job.id, result.result, body, job.leaseToken);
          }
          // A cancel can land while the derivative uploads; check again before completing.
          if (cancelRequested) await reportCanceled();
          else {
            stopHeartbeat();
            await this.client.complete(job.id, result.result, job.leaseToken);
          }
          if (cancelRequested && speechDerivative !== undefined)
            this.runtime.removeDerivative(speechDerivative);
        }
        leasedJobId = undefined;
        leasedJobToken = undefined;
      } catch (error) {
        // The job is finished from here on, so its heartbeats stop before anything is reported.
        stopHeartbeat();
        // A revoked/expired session cannot recover through the current loop:
        // the session store has already been cleared by the client, so keep
        // polling would only produce an endless "not authorized" loop. Exit so
        // the desktop app's supervisor can start the Worker again with a fresh token.
        if (speechDerivative !== undefined) this.runtime.removeDerivative(speechDerivative);
        if (error instanceof WorkerSessionExpiredError) throw error;
        const message = error instanceof Error ? error.message : 'unknown Worker failure';
        this.runtime.log.write(`Worker job failed: ${message.slice(0, 240)}`);
        if (leasedJobId !== undefined) {
          try {
            // An unverified speech process must not be reported as safely canceled.
            const cleanupUnverified =
              error instanceof Error && 'code' in error && error.code === 'CLEANUP_UNVERIFIED';
            await this.client.fail(
              leasedJobId,
              cleanupUnverified
                ? 'CLEANUP_UNVERIFIED'
                : cancelRequested
                  ? 'canceled'
                  : message.slice(0, 240),
              leasedJobToken,
            );
          } catch (failError) {
            this.runtime.log.write(
              `Unable to mark ${leasedJobId} failed: ${
                failError instanceof Error ? failError.message : 'unknown error'
              }`,
            );
          }
          leasedJobId = undefined;
          leasedJobToken = undefined;
        }
        await sleep(pollIntervalMs);
      } finally {
        stopHeartbeat();
      }
    }
  }

  private async runGpuPreviewLoop(
    stopped: () => boolean,
    idlePollIntervalMs: number,
  ): Promise<void> {
    const host = this.gpuPreviewHost;
    if (host === undefined) return;
    while (!stopped()) {
      try {
        const request = await this.client.nextGpuPreview();
        if (request === undefined) {
          // Preview requests are pushed into the control plane. Polling at 25Hz
          // while idle needlessly authenticates and queries Postgres thousands
          // of times per minute. Keep the active path immediate, but bound idle
          // traffic to the configured supervisor cadence.
          await sleep(idlePollIntervalMs);
          continue;
        }
        const startedAt = Date.now();
        const response = await host.render(request);
        await this.client.completeGpuPreview(response);
        this.runtime.log.write(
          `GPU preview ${request.requestId} rendered ${response.width}x${response.height} in ${Date.now() - startedAt}ms`,
        );
      } catch (error) {
        if (error instanceof WorkerSessionExpiredError) throw error;
        this.runtime.log.write(
          `GPU preview failed: ${error instanceof Error ? error.message.slice(0, 180) : 'unknown error'}`,
        );
        await sleep(500);
      }
    }
  }
}
