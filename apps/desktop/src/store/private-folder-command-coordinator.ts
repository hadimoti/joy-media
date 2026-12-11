import { Worker } from 'node:worker_threads';
import { isAbsolute, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SqliteProjectFolderCatalog } from '@joy-media/project-persistence/desktop';
import { createExitObservedProjectFolderWorker } from './project-folder-worker-termination.js';
import type { ProjectFolderWorkerClient } from './project-folder-service.js';

type PendingStore = ReturnType<SqliteProjectFolderCatalog['pendingCommandRequests']>;
type PendingRecord = NonNullable<ReturnType<PendingStore['read']>>;
type Attempt = {
  readonly projectId: string;
  readonly token: string;
  readonly serializedRequest: string;
  readonly worker: Worker;
  client?: ProjectFolderWorkerClient;
  active: boolean;
  exited: boolean;
};

type DispatchResult =
  | { readonly kind: 'confirmed'; readonly serializedResponse: string }
  | { readonly kind: 'uncertain' | 'blocked' };

/**
 * Private trusted-host coordination only. It does not authenticate the actor or
 * reconcile editor drafts. The catalog and its workers use the same host-supplied
 * configuration; no renderer or CLI may supply it as an authorization grant.
 *
 * An attempt is owned only by this instance. After a restart, an uncertain
 * record has no trustworthy worker-exit witness here and is never retried.
 * Methods do not dispatch on construction, read, stage, acknowledgement, or exit.
 */
export class PrivateFolderCommandCoordinator {
  private readonly catalog: SqliteProjectFolderCatalog;
  private readonly pending: PendingStore;
  private readonly config: { readonly catalogPath: string; readonly projectsRoot: string };
  private readonly attempts = new Map<string, Attempt>();

  constructor(config: { readonly catalogPath: string; readonly projectsRoot: string }) {
    if (
      !isAbsolute(config.catalogPath) ||
      normalize(config.catalogPath) !== config.catalogPath ||
      !isAbsolute(config.projectsRoot) ||
      normalize(config.projectsRoot) !== config.projectsRoot
    )
      throw new Error('Invalid private folder coordinator configuration');
    // Copy configuration so later caller mutation cannot redirect a worker.
    this.config = { catalogPath: config.catalogPath, projectsRoot: config.projectsRoot };
    this.catalog = new SqliteProjectFolderCatalog(this.config.catalogPath);
    try {
      // First-time initialization is intentionally a separate, verified host action.
      this.pending = this.catalog.pendingCommandRequests();
    } catch (error) {
      this.catalog.close();
      throw error;
    }
  }

  stage(serializedRequest: string): ReturnType<PendingStore['stage']> {
    return this.pending.stage(serializedRequest);
  }

  read(projectId: string): PendingRecord | undefined {
    return this.pending.read(projectId);
  }

  list(): PendingRecord[] {
    return this.pending.list();
  }

  /** Cancel an exact staged request before any worker has claimed it. */
  discardUnsent(projectId: string, token: string, serializedRequest: string): boolean {
    return this.pending.discardUnsent(projectId, token, serializedRequest);
  }

  /** Claim and dispatch only an unsent record selected by its catalog token. */
  async dispatch(projectId: string, token: string): Promise<DispatchResult> {
    const record = this.pending.read(projectId);
    const previous = this.attempts.get(projectId);
    if (
      record === undefined ||
      record.state !== 'staged-unsent' ||
      record.token !== token ||
      (previous !== undefined && (previous.active || !previous.exited))
    )
      return { kind: 'blocked' };

    // Nothing may be sent if this durable claim fails or has an ambiguous outcome.
    // A previous, completed record's witness must never authorize this record.
    this.attempts.delete(projectId);
    if (!this.pending.beginDispatch(projectId, token, record.serializedRequest))
      return { kind: 'blocked' };
    return this.startAttempt(record);
  }

  /** Retry only this instance's exact attempt after that particular worker exits. */
  async retry(projectId: string, token: string): Promise<DispatchResult> {
    const previous = this.attempts.get(projectId);
    if (previous === undefined || previous.token !== token || previous.active || !previous.exited)
      return { kind: 'blocked' };
    const record = this.pending.read(projectId);
    if (
      record === undefined ||
      record.state !== 'dispatch-uncertain' ||
      record.token !== token ||
      record.serializedRequest !== previous.serializedRequest
    )
      return { kind: 'blocked' };

    // Consume this witness before starting the next attempt. If creating or
    // observing that worker fails, the older exit cannot authorize another try.
    this.attempts.delete(projectId);
    return this.startAttempt(record);
  }

  /** Drain and stop explicitly; a resolved shutdown or terminate call is not exit proof. */
  async stop(projectId: string, token: string): Promise<boolean> {
    const attempt = this.attempts.get(projectId);
    if (attempt === undefined || attempt.token !== token) return false;
    if (attempt.exited) return true;
    try {
      if (attempt.client === undefined) await attempt.worker.terminate();
      else await attempt.client.shutdown();
    } catch {
      /* only an observed exit establishes that the worker stopped */
    }
    return attempt.exited;
  }

  /** Acknowledgement is separate and bound to the exact receipt the caller saw. */
  acknowledge(projectId: string, token: string, serializedResponse: string): boolean {
    const record = this.pending.read(projectId);
    if (
      record === undefined ||
      record.state !== 'confirmed' ||
      record.token !== token ||
      record.serializedResponse !== serializedResponse
    )
      return false;
    return this.pending.acknowledge(projectId, token, record.serializedRequest);
  }

  /** The host must explicitly stop workers before discarding their witnesses. */
  close(): void {
    if ([...this.attempts.values()].some((attempt) => attempt.active || !attempt.exited))
      throw new Error('Project folder command workers have not exited');
    this.catalog.close();
  }

  private startAttempt(record: PendingRecord): Promise<DispatchResult> {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./project-folder-worker.js', import.meta.url), {
        workerData: this.config,
      });
    } catch {
      // The committed claim remains uncertain; no worker identity can be inferred.
      return Promise.resolve({ kind: 'uncertain' });
    }

    const attempt: Attempt = {
      projectId: record.projectId,
      token: record.token,
      serializedRequest: record.serializedRequest,
      worker,
      active: true,
      exited: false,
    };
    // Retain even an unobservable worker so close cannot discard it as stopped.
    this.attempts.set(record.projectId, attempt);
    let observed: ReturnType<typeof createExitObservedProjectFolderWorker>;
    try {
      observed = createExitObservedProjectFolderWorker(worker);
    } catch {
      // No command was sent. Without a witness, neither retry nor close is safe.
      attempt.active = false;
      try {
        void worker.terminate().catch(() => undefined);
      } catch {
        /* no exit proof */
      }
      return Promise.resolve({ kind: 'uncertain' });
    }
    attempt.client = observed.client;
    void observed.exited.then(() => {
      attempt.exited = true;
    });
    return this.send(attempt, observed.client);
  }

  private async send(attempt: Attempt, client: ProjectFolderWorkerClient): Promise<DispatchResult> {
    try {
      const response = await client.requestStagedCommand(attempt.serializedRequest);
      const serializedResponse = JSON.stringify(response);
      // A worker message with undefined fields or other lossy JSON data must not
      // be normalized into a valid-looking receipt by serialization.
      if (
        typeof serializedResponse !== 'string' ||
        Buffer.byteLength(serializedResponse, 'utf8') > 8 * 1024 ||
        !isDeepStrictEqual(JSON.parse(serializedResponse), response)
      )
        return { kind: 'uncertain' };
      // The catalog validates the transport ID, bound project and base revision,
      // receipt shape, and durable confirmation against this exact request.
      if (
        !this.pending.confirm(
          attempt.projectId,
          attempt.token,
          attempt.serializedRequest,
          serializedResponse,
        )
      )
        return { kind: 'uncertain' };
      return { kind: 'confirmed', serializedResponse };
    } catch {
      // A send, response, or confirmation failure cannot establish an outcome.
      return { kind: 'uncertain' };
    } finally {
      attempt.active = false;
    }
  }
}
