import type { Worker } from 'node:worker_threads';
import { ProjectFolderWorkerClient } from './project-folder-service.js';

/** Private observation for a new client; exit alone does not authorize a retry. */
export function createExitObservedProjectFolderWorker(
  worker: Worker,
  shutdownTimeoutMs?: number,
  disposePreviewScratch?: () => Promise<void>,
): {
  readonly client: ProjectFolderWorkerClient;
  readonly exited: Promise<void>;
} {
  const client = new ProjectFolderWorkerClient(worker, shutdownTimeoutMs, disposePreviewScratch);
  const exited = new Promise<void>((resolve) => {
    worker.once('exit', () => resolve());
  });
  return Object.freeze({ client, exited });
}
