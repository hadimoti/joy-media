import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';
import { ensureProjectDocumentSchema, SqliteProjectDocumentStore, type ProjectDocumentWrite } from './project-documents.js';
import {
  createFolderProject,
  openProjectFolder,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  ProjectHeadTrashedError,
  ProjectHeadPublicationInProgressError,
  ProjectLifecycleConflictError,
  InvalidProjectHeadInputError,
  withProjectFolderOperation,
  type ProjectFolderHandle,
  type ProjectHeadCommitRequest,
} from '@joy-media/project-persistence/desktop';
import {
  isProjectFolderWorkerRequest,
  type ProjectFolderOperation,
  type ProjectFolderWorkerRequest,
  type ProjectFolderWorkerResponse,
} from './project-folder-worker-protocol.js';

type Handler = (request: ProjectFolderWorkerRequest) => Promise<unknown>;
type Handlers = Partial<Record<ProjectFolderOperation, Handler>>;

/**
 * Dispatches only explicitly installed operations and orders each project's work.
 * Handlers must validate their own payload, resolve trusted locators, and enforce
 * project identity and lease. The envelope alone does not grant access.
 */
export function createProjectFolderWorkerDispatcher(handlers: Handlers) {
  const queues = new Map<string, Promise<void>>();

  return async (value: unknown): Promise<ProjectFolderWorkerResponse | undefined> => {
    if (!isProjectFolderWorkerRequest(value)) return undefined;
    const handler = handlers[value.operation];
    if (handler === undefined) {
      return { version: 1, requestId: value.requestId, ok: false, code: 'unavailable' };
    }

    const preceding = queues.get(value.projectId) ?? Promise.resolve();
    const result = preceding.then(async (): Promise<ProjectFolderWorkerResponse> => {
      try {
        const response = await handler(value);
        return { version: 1, requestId: value.requestId, ok: true, value: response };
      } catch (error) {
        // Return only known domain classifications, never filesystem exception text or paths.
        if (error instanceof StaleProjectHeadError)
          return { version: 1, requestId: value.requestId, ok: false, code: 'stale', currentRevision: error.currentRevision };
        const code = error instanceof ProjectHeadRequestConflictError ? 'request-conflict' :
          error instanceof ProjectHeadRequestRetiredError ? 'request-retired' :
          error instanceof ProjectHeadTrashedError ? 'trashed' :
          error instanceof ProjectHeadPublicationInProgressError ? 'publication-in-progress' :
          error instanceof ProjectLifecycleConflictError ? 'lifecycle-conflict' :
          error instanceof InvalidProjectHeadInputError ? 'invalid-input' : 'operation-failed';
        return { version: 1, requestId: value.requestId, ok: false, code };
      }
    });
    const settled = result.then(() => undefined);
    queues.set(value.projectId, settled);
    void settled.then(() => {
      if (queues.get(value.projectId) === settled) queues.delete(value.projectId);
    });
    return result;
  };
}

interface FolderSession {
  readonly handle: ProjectFolderHandle;
  readonly heads: SqliteProjectHeadStore;
}
interface WorkerConfiguration {
  readonly catalogPath: string;
  readonly projectsRoot: string;
}

/** Only the main process may supply configuration; renderer messages never supply paths. */
export function createProjectFolderWorkerRuntime(config: WorkerConfiguration) {
  const catalog = new SqliteProjectFolderCatalog(config.catalogPath);
  const sessions = new Map<string, FolderSession>();

  const getSession = async (projectId: string): Promise<FolderSession | undefined> => {
    const existing = sessions.get(projectId);
    if (existing !== undefined) return existing;
    const locator = catalog.get(projectId);
    if (locator === undefined) return undefined;
    const opened = await openProjectFolder(locator.root, projectId, 'write');
    if (!opened.ok) throw new Error(opened.code);
    try {
      const attached = await withProjectFolderOperation(
        opened.value, projectId, true, database => {
          ensureProjectDocumentSchema(database);
          return new SqliteProjectHeadStore({ database });
        },
      );
      if (!attached.ok) throw new Error(attached.code);
      const session = { handle: opened.value, heads: attached.value };
      sessions.set(projectId, session);
      return session;
    } catch (error) {
      await opened.value.close();
      throw error;
    }
  };

  const inSession = async (
    request: ProjectFolderWorkerRequest,
    write: boolean,
    action: (session: FolderSession, database: DatabaseSync) => unknown,
  ): Promise<unknown> => {
    const session = await getSession(request.projectId);
    if (session === undefined) return { kind: 'unbound' };
    const result = await withProjectFolderOperation(
      session.handle, request.projectId, write, database => action(session, database),
    );
    if (!result.ok) throw new Error(result.code);
    return { kind: 'bound', value: result.value };
  };

  const commitRequest = (request: ProjectFolderWorkerRequest): ProjectHeadCommitRequest => {
    const value = request.payload;
    if (typeof value !== 'object' || value === null || Array.isArray(value) ||
        (value as Record<string, unknown>).projectId !== request.projectId) {
      throw new Error('Invalid project identity');
    }
    return value as ProjectHeadCommitRequest;
  };

  const dispatch = createProjectFolderWorkerDispatcher({
    'head.read': request => inSession(request, false, session => session.heads.readHead(request.projectId)),
    'head.inspect': request => inSession(request, false, session => session.heads.inspectHead(request.projectId)),
    'head.commit': request => inSession(request, true, session => session.heads.commit(commitRequest(request))),
    'head.commit-with-undo': request => inSession(request, true, session => session.heads.commitWithUndo(commitRequest(request))),
    'head.receipt': request => inSession(request, false, session => session.heads.readReceiptForRequest(commitRequest(request))),
    'head.retire': request => inSession(request, true, session => session.heads.retireApproved(commitRequest(request))),
    'head.purge': request => inSession(request, true, session => {
      const value = request.payload;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid purge');
      const data = value as Record<string, unknown>;
      if ((data.expectedRevision !== null && typeof data.expectedRevision !== 'string') ||
          (data.expectedLifecycleGeneration !== undefined &&
           (!Number.isSafeInteger(data.expectedLifecycleGeneration) || (data.expectedLifecycleGeneration as number) < 0)))
        throw new Error('Invalid purge');
      session.heads.purgeHead(request.projectId, data.expectedRevision as string | null,
        data.expectedLifecycleGeneration as number | undefined);
      return null;
    }),
    'lifecycle.read': request => inSession(request, false, session => session.heads.projectLifecycle(request.projectId)),
    'lifecycle.transition': request => inSession(request, true, session => {
      const value = request.payload;
      if (typeof value !== 'object' || value === null || Array.isArray(value) ||
          (value as Record<string, unknown>).projectId !== request.projectId) throw new Error('Invalid identity');
      return session.heads.transitionProjectLifecycle(
        value as Parameters<SqliteProjectHeadStore['transitionProjectLifecycle']>[0],
      );
    }),
    'document.read': request => inSession(request, false, (_session, database) => {
      const value = request.payload;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid document request');
      const revisionId = (value as Record<string, unknown>).revisionId;
      if (revisionId !== undefined && typeof revisionId !== 'string') throw new Error('Invalid revision');
      return new SqliteProjectDocumentStore(database, () => new Date().toISOString())
        .get(request.projectId, revisionId);
    }),
    'document.write': request => inSession(request, true, (_session, database) => {
      const value = request.payload;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid document request');
      const data = value as Record<string, unknown>;
      if (data.projectId !== request.projectId || typeof data.baseRevisionId !== 'string' ||
          typeof data.revisionId !== 'string' || typeof data.document !== 'object' ||
          data.document === null || Array.isArray(data.document)) throw new Error('Invalid document request');
      return new SqliteProjectDocumentStore(database, () => new Date().toISOString())
        .put(value as ProjectDocumentWrite);
    }),
    'close': async request => {
      const session = sessions.get(request.projectId);
      if (session === undefined) return { kind: 'closed' };
      session.heads.close();
      await session.handle.close();
      sessions.delete(request.projectId);
      return { kind: 'closed' };
    },
    'create': async request => {
      const payload = request.payload;
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload))
        throw new Error('Invalid create request');
      const value = payload as Record<string, unknown>;
      if (typeof value.title !== 'string' || typeof value.commit !== 'object' || value.commit === null ||
          (value.commit as Record<string, unknown>).projectId !== request.projectId)
        throw new Error('Invalid create request');
      const result = await createFolderProject({
        catalogPath: config.catalogPath, projectsRoot: config.projectsRoot, title: value.title,
        commit: value.commit as ProjectHeadCommitRequest,
      });
      if (!result.ok) return { kind: 'error', code: result.code };
      return { kind: 'created', ...result.value };
    },  });
  return { dispatch };
}

if (!isMainThread && parentPort !== null) {
  const config = workerData as WorkerConfiguration;
  if (typeof config?.catalogPath !== 'string' || typeof config?.projectsRoot !== 'string')
    throw new Error('Invalid worker configuration');
  const runtime = createProjectFolderWorkerRuntime(config);
  parentPort.on('message', (message: unknown) => {
    void runtime.dispatch(message).then(response => {
      if (response !== undefined) parentPort!.postMessage(response);
    });
  });
}
