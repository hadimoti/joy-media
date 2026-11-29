import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { StaleProjectHeadError, ProjectHeadRequestConflictError, ProjectHeadRequestRetiredError,
  ProjectHeadTrashedError, ProjectHeadPublicationInProgressError, ProjectLifecycleConflictError,
  InvalidProjectHeadInputError, ProjectFolderLegacyAdmissionError } from '@joy-media/project-persistence/desktop';
import type { AsyncProjectHeadPort, AsyncProjectDocumentPort, ProjectHeadPort, ProjectDocumentPort } from '../main/media-channel.js';
import {
  isProjectFolderWorkerRequest,
  ProjectFolderServiceError,
  type ProjectFolderOperation,
  type ProjectFolderWorkerRequest,
  type ProjectFolderWorkerResponse,
} from './project-folder-worker-protocol.js';

/** A failed worker can have completed a write. Callers must reconcile before retrying. */
export class ProjectFolderWorkerOutcomeUnknownError extends Error {
  constructor(readonly failures?: ReadonlyArray<{ readonly projectId?: string; readonly phase: 'head' | 'folder' | 'catalog' }>) {
    super('Project folder operation outcome is unknown');
    this.name = 'ProjectFolderWorkerOutcomeUnknownError';
  }
}

interface Pending {
  readonly resolve: (value: ProjectFolderWorkerResponse) => void;
  readonly reject: (error: Error) => void;
}

/** Owns request correlation and orderly drain; payload validation belongs to the worker. */
export class ProjectFolderWorkerClient {
  private readonly pending = new Map<string, Pending>();
  private closing = false;
  private failed = false;
  private drainWaiters: Array<() => void> = [];
  private shutdownPromise: Promise<void> | undefined;

  constructor(private readonly worker: Worker, private readonly shutdownTimeoutMs = 10_000) {
    worker.on('message', (message: unknown) => this.receive(message));
    worker.on('error', () => this.fail());
    worker.on('exit', () => this.fail());
  }

  request(projectId: string, operation: ProjectFolderOperation, payload: unknown): Promise<ProjectFolderWorkerResponse> {
    if (this.closing || this.failed || operation === 'shutdown') return Promise.reject(new ProjectFolderWorkerOutcomeUnknownError());
    return this.send(projectId, operation, payload);
  }

  private send(projectId: string, operation: ProjectFolderOperation, payload: unknown): Promise<ProjectFolderWorkerResponse> {
    const request: ProjectFolderWorkerRequest = {
      version: 1, requestId: randomUUID(), projectId, operation, payload,
    };
    if (!isProjectFolderWorkerRequest(request)) return Promise.reject(new Error('Invalid project folder request'));
    return new Promise((resolve, reject) => {
      this.pending.set(request.requestId, { resolve, reject });
      try {
        this.worker.postMessage(request);
      } catch {
        this.pending.delete(request.requestId);
        this.notifyDrained();
        reject(new ProjectFolderWorkerOutcomeUnknownError());
      }
    });
  }

  /** Prevent new work, wait for replies, then stop the owned worker. */
  shutdown(): Promise<void> {
    if (this.shutdownPromise !== undefined) return this.shutdownPromise;
    this.closing = true;
    this.shutdownPromise = (async () => {
      let primary: unknown;
      const bounded = async <T>(work: Promise<T>): Promise<T> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([work, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new ProjectFolderWorkerOutcomeUnknownError()), this.shutdownTimeoutMs);
          })]);
        } finally { if (timer !== undefined) clearTimeout(timer); }
      };
      try {
        await bounded((async () => {
          if (this.pending.size > 0) await new Promise<void>(resolve => this.drainWaiters.push(resolve));
          if (this.failed) throw new ProjectFolderWorkerOutcomeUnknownError();
          const result = await this.send('worker-control', 'shutdown', {});
          if (!result.ok) throw new ProjectFolderWorkerOutcomeUnknownError(result.failures);
          if (typeof result.value !== 'object' || result.value === null ||
              (result.value as { kind?: unknown }).kind !== 'closed')
            throw new ProjectFolderWorkerOutcomeUnknownError();
        })());
      } catch (error) {
        primary = error;
        this.fail();
      } finally {
        try { await bounded(this.worker.terminate()); }
        catch (error) {
          primary = primary === undefined ? error : new AggregateError([primary, error], 'Folder worker shutdown failed');
        }
      }
      if (primary !== undefined) throw primary;
    })();
    return this.shutdownPromise;
  }

  private receive(message: unknown): void {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      this.fail();
      return;
    }
    const response = message as Record<string, unknown>;
    const requestId = response.requestId;
    if (response.version !== 1 || typeof requestId !== 'string' ||
        (response.ok !== true && response.ok !== false) ||
        (response.ok === false && typeof response.code !== 'string') ||
        (response.ok === false && response.code === 'stale' &&
          response.currentRevision !== null && typeof response.currentRevision !== 'string') ||
        (response.ok === true && !Object.hasOwn(response, 'value'))) {
      this.fail();
      return;
    }
    if (response.ok === false && response.code === 'shutdown-failed' &&
        (!Array.isArray(response.failures) || response.failures.length > 4096 ||
          !response.failures.every((item: unknown) => {
            if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
            const failure = item as Record<string, unknown>;
            return ['head', 'folder', 'catalog'].includes(String(failure.phase)) &&
              (failure.projectId === undefined || (typeof failure.projectId === 'string' &&
                /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(failure.projectId)));
          }))) {
      this.fail();
      return;
    }
    const pending = this.pending.get(requestId);
    if (pending === undefined) {
      this.fail();
      return;
    }
    this.pending.delete(requestId);
    pending.resolve(message as ProjectFolderWorkerResponse);
    this.notifyDrained();
  }

  private fail(): void {
    if (this.failed) return;
    this.failed = true;
    for (const pending of this.pending.values()) pending.reject(new ProjectFolderWorkerOutcomeUnknownError());
    this.pending.clear();
    this.notifyDrained();
  }

  private notifyDrained(): void {
    if (this.pending.size !== 0) return;
    for (const resolve of this.drainWaiters.splice(0)) resolve();
  }
}

/** Only trusted main-process configuration is passed to the worker. */
export function startProjectFolderWorker(config: {
  readonly catalogPath: string;
  readonly projectsRoot: string;
}): ProjectFolderWorkerClient {
  const worker = new Worker(new URL('./project-folder-worker.js', import.meta.url), { workerData: config });
  return new ProjectFolderWorkerClient(worker);
}

/** Route a catalog-bound project only to its worker; fallback is for an unbound legacy ID. */
export function createProjectFolderPorts(
  client: ProjectFolderWorkerClient,
  legacyHeads: ProjectHeadPort,
  legacyDocuments: ProjectDocumentPort,
): { readonly heads: AsyncProjectHeadPort; readonly documents: AsyncProjectDocumentPort } {
  const run = async <T>(
    projectId: string, operation: ProjectFolderOperation, payload: unknown, fallback: () => T,
  ): Promise<T> => {
    const response = await client.request(projectId, operation, payload);
    if (!response.ok) {
      switch (response.code) {
        case 'stale': throw new StaleProjectHeadError(response.currentRevision ?? null);
        case 'request-conflict': throw new ProjectHeadRequestConflictError();
        case 'request-retired': throw new ProjectHeadRequestRetiredError();
        case 'trashed': throw new ProjectHeadTrashedError();
        case 'publication-in-progress': throw new ProjectHeadPublicationInProgressError();
        case 'lifecycle-conflict': throw new ProjectLifecycleConflictError();
        case 'invalid-input': throw new InvalidProjectHeadInputError('Invalid project request');
        case 'busy': case 'changed': case 'missing': case 'wrong-project': case 'damaged':
        case 'unsafe-path': case 'read-only': case 'closed': case 'unsupported': case 'recovery': case 'io':
          throw new ProjectFolderServiceError(response.code);
        default: throw new Error('Project folder operation failed');
      }
    }
    const value = response.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid worker response');
    const result = value as { kind?: unknown; value?: unknown };
    if (result.kind === 'unbound') {
      try { return fallback(); }
      catch (error) {
        if (error instanceof ProjectFolderLegacyAdmissionError) throw new ProjectFolderServiceError('recovery');
        throw error;
      }
    }
    if (result.kind !== 'bound') throw new Error('Invalid worker response');
    return result.value as T;
  };
  const heads: AsyncProjectHeadPort = {
    readHead: projectId => run(projectId, 'head.read', {}, () => legacyHeads.readHead(projectId)),
    inspectHead: projectId => run(projectId, 'head.inspect', {}, () => legacyHeads.inspectHead(projectId)),
    commit: request => run(request.projectId, 'head.commit', request, () => legacyHeads.commit(request)),
    purgeHead: (projectId, expectedRevision, expectedLifecycleGeneration) =>
      run(projectId, 'head.purge', { expectedRevision, expectedLifecycleGeneration },
        () => legacyHeads.purgeHead(projectId, expectedRevision, expectedLifecycleGeneration)),
    ...(legacyHeads.commitWithUndo === undefined ? {} : {
      commitWithUndo: request => run(request.projectId, 'head.commit-with-undo', request, () => legacyHeads.commitWithUndo!(request)),
    }),
    ...(legacyHeads.retireApproved === undefined ? {} : {
      retireApproved: request => run(request.projectId, 'head.retire', request, () => legacyHeads.retireApproved!(request)),
    }),
    ...(legacyHeads.readReceiptForRequest === undefined ? {} : {
      readReceiptForRequest: request => run(request.projectId, 'head.receipt', request, () => legacyHeads.readReceiptForRequest!(request)),
    }),
    ...(legacyHeads.projectLifecycle === undefined ? {} : {
      projectLifecycle: projectId => run(projectId, 'lifecycle.read', {}, () => legacyHeads.projectLifecycle!(projectId)),
    }),
    ...(legacyHeads.transitionProjectLifecycle === undefined ? {} : {
      transitionProjectLifecycle: request => run(request.projectId, 'lifecycle.transition', request,
        () => legacyHeads.transitionProjectLifecycle!(request)),
    }),
  };
  const documents: AsyncProjectDocumentPort = {
    get: (projectId, revisionId) => run(projectId, 'document.read', { revisionId },
      () => legacyDocuments.get(projectId, revisionId)),
    put: write => run(write.projectId, 'document.write', write, () => legacyDocuments.put(write)),
  };
  return { heads, documents };
}

/** Main-process create and close; caller supplies no filesystem paths. */
export function createProjectFolderControl(client: ProjectFolderWorkerClient) {
  return {
    async create(title: string, request: Parameters<ProjectHeadPort['commit']>[0]): Promise<unknown> {
      const response = await client.request(request.projectId, 'create', { title, commit: request });
      if (!response.ok) return { kind: 'error', code: response.code };
      return response.value;
    },
    async preview(projectId: string, request: import('./project-folder-preview.js').FolderPreviewRequest): Promise<unknown> {
      const response = await client.request(projectId, 'media.preview', request);
      if (!response.ok) return { kind: 'unavailable' };
      const result = response.value as { kind?: unknown; value?: unknown } | undefined;
      if (result?.kind === 'unbound') return { kind: 'unbound' };
      return result?.kind === 'bound' ? result.value : { kind: 'unavailable' };
    },
    async restoreOriginal(projectId: string, request: { assetId: string; expectedRevision: string; dataBase64: string }): Promise<unknown> {
      const response = await client.request(projectId, 'media.restore-original', request);
      if (!response.ok) return { kind: 'unavailable' };
      const result = response.value as { kind?: unknown; value?: unknown } | undefined;
      return result?.kind === 'bound' ? result.value : { kind: 'unavailable' };
    },
    async importReplacement(projectId: string, request: import('./project-folder-preview.js').FolderReplacementRequest): Promise<unknown> {
      const response = await client.request(projectId, 'media.import-replacement', request);
      if (!response.ok) return { kind: 'unavailable' };
      const result = response.value as { kind?: unknown; value?: unknown } | undefined;
      return result?.kind === 'bound' ? result.value : { kind: 'unavailable' };
    },
    async close(projectId: string): Promise<unknown> {
      const response = await client.request(projectId, 'close', {});
      if (!response.ok) return { kind: 'error', code: response.code };
      return response.value;
    },
  };
}
