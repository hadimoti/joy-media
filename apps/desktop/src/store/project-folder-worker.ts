import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { ensureProjectDocumentSchema, SqliteProjectDocumentStore, type ProjectDocumentWrite } from './project-documents.js';
import {
  createFolderProject,
  openProjectFolder,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  readSavedProjectHeadFromDatabase,
  readSavedProjectLifecycleFromDatabase,
  readProjectHeadRequestFromDatabase,
  assertValidProjectHeadCommitRequest,
  StaleProjectHeadError,
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  ProjectHeadTrashedError,
  ProjectHeadPublicationInProgressError,
  ProjectLifecycleConflictError,
  InvalidProjectHeadInputError,
  withProjectFolderOperation,
  captureProjectFolderBinding,
  sameProjectFolderBinding,
  type ProjectFolderHandle,
  type ProjectHeadCommitRequest,
} from '@joy-media/project-persistence/desktop';
import {
  isProjectFolderWorkerRequest,
  ProjectFolderServiceError,
  type ProjectFolderOperation,
  type ProjectFolderWorkerRequest,
  type ProjectFolderWorkerResponse,
} from './project-folder-worker-protocol.js';

import { parseFolderPreviewRequest, readFolderPreview, parseFolderRestoreRequest, restoreFolderOriginal, parseFolderReplacementRequest, importFolderReplacement } from './project-folder-preview.js';

import { FolderPreviewSnapshots, FOLDER_PREVIEW_TOKEN } from './project-folder-preview-snapshots.js';
import { FolderRecoveryUploads, parseFolderRecoveryRequest } from './project-folder-recovery.js';
import { prepareSelectedFolderPackage, createFolderPackagePublication } from './project-folder-package.js';
import { parseFolderDuplicateRequest } from '@joy-media/project-persistence';
import { duplicateSavedFolder } from './project-folder-duplicate.js';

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
        if (error instanceof ProjectFolderShutdownError)
          return { version: 1, requestId: value.requestId, ok: false, code: 'shutdown-failed', failures: error.failures };
        if (error instanceof StaleProjectHeadError)
          return { version: 1, requestId: value.requestId, ok: false, code: 'stale', currentRevision: error.currentRevision };
        const code = error instanceof ProjectFolderServiceError ? error.code :
          error instanceof ProjectHeadRequestConflictError ? 'request-conflict' :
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
  readonly heads?: SqliteProjectHeadStore;
}
type CloseFailure = { readonly projectId?: string; readonly phase: 'head' | 'folder' | 'catalog' };
class ProjectFolderShutdownError extends Error {
  constructor(readonly failures: CloseFailure[]) { super('Project folder shutdown failed'); }
}

/** Attempt all cleanup steps, retaining each failed phase without exposing host paths. */
export async function closeProjectFolderSessions(
  sessions: Map<string, FolderSession>, closeCatalog: () => void,
): Promise<void> {
  const failures: CloseFailure[] = [];
  for (const [projectId, session] of sessions) {
    try { session.heads?.close(); } catch { failures.push({ projectId, phase: 'head' }); }
    try { await session.handle.close(); } catch { failures.push({ projectId, phase: 'folder' }); }
    sessions.delete(projectId);
  }
  try { closeCatalog(); } catch { failures.push({ phase: 'catalog' }); }
  if (failures.length > 0) throw new ProjectFolderShutdownError(failures);
}

interface WorkerConfiguration {
  readonly catalogPath: string;
  readonly projectsRoot: string;
  readonly previewScratchRoot?: string;
}

/** Only the main process may supply configuration; renderer messages never supply paths. */
export function createProjectFolderWorkerRuntime(config: WorkerConfiguration) {
  const catalog = new SqliteProjectFolderCatalog(config.catalogPath);
  const sessions = new Map<string, FolderSession>();
  const snapshots = new FolderPreviewSnapshots();
  const recovery = new FolderRecoveryUploads(config.previewScratchRoot);
  const previewCancellation = new AbortController();


  const getSession = async (projectId: string, write: boolean): Promise<FolderSession | undefined> => {
    const existing = sessions.get(projectId);
    const disposition = catalog.projectDisposition(projectId);
    if (disposition.kind === 'pending') throw new ProjectFolderServiceError('recovery');
    if (disposition.kind === 'unbound') {
      if (existing !== undefined) throw new ProjectFolderServiceError('changed');
      return undefined;
    }
    const locator = disposition.record;
    if (locator.binding === undefined) throw new ProjectFolderServiceError('changed');
    if (existing !== undefined) {
      const captured = captureProjectFolderBinding(existing.handle);
      if (!captured.ok) throw new ProjectFolderServiceError(captured.code);
      if (!sameProjectFolderBinding(locator.binding, captured.value))
        throw new ProjectFolderServiceError('changed');
      if (!write || existing.handle.mode === 'write') return existing;
      await existing.handle.close();
      sessions.delete(projectId);
    }
    const opened = await openProjectFolder(locator.root, projectId, write ? 'write' : 'read-only', undefined, locator.binding);
    if (!opened.ok) throw new ProjectFolderServiceError(opened.code);
    try {
      const captured = captureProjectFolderBinding(opened.value);
      if (!captured.ok) throw new ProjectFolderServiceError(captured.code);
      if (!sameProjectFolderBinding(locator.binding, captured.value))
        throw new ProjectFolderServiceError('changed');
      if (!write) {
        const session = { handle: opened.value };
        sessions.set(projectId, session);
        return session;
      }
      const attached = await withProjectFolderOperation(
        opened.value, projectId, true, database => {
          ensureProjectDocumentSchema(database);
          return new SqliteProjectHeadStore({ database });
        },
      );
      if (!attached.ok) throw new ProjectFolderServiceError(attached.code);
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
    const session = await getSession(request.projectId, write);
    if (session === undefined) return { kind: 'unbound' };
    const result = await withProjectFolderOperation(
      session.handle, request.projectId, write, database => action(session, database),
    );
    if (!result.ok) throw new ProjectFolderServiceError(result.code);
    return { kind: 'bound', value: result.value };
  };

  const commitRequest = (request: ProjectFolderWorkerRequest): ProjectHeadCommitRequest => {
    const value = request.payload;
    if (typeof value !== 'object' || value === null || Array.isArray(value) ||
        (value as Record<string, unknown>).projectId !== request.projectId) {
      throw new InvalidProjectHeadInputError('Invalid project identity');
    }
    const validated = value as ProjectHeadCommitRequest;
    assertValidProjectHeadCommitRequest(validated);
    return validated;
  };

  const dispatch = createProjectFolderWorkerDispatcher({

    'head.read': request => inSession(request, false, (_session, database) => readSavedProjectHeadFromDatabase(database, request.projectId)),
    'media.preview': async request => {
      const preview = parseFolderPreviewRequest(request.payload);
      if (preview === undefined) throw new InvalidProjectHeadInputError('Invalid folder preview');
      let token: string | undefined;
      try {
        return await inSession(request, false, async (session, database) => {
          const result = await readFolderPreview(session.handle, database, preview, snapshots, config.previewScratchRoot, previewCancellation.signal);
          if (result.kind === 'stream') token = result.token;
          return result;
        });
      } catch (error) {
        if (token !== undefined) await snapshots.release(request.projectId, token);
        throw error;
      }
    },
    'media.preview.access': request => {
      const payload = request.payload as { token?: unknown } | null;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
          Object.keys(payload).length !== 1 || typeof payload.token !== 'string' || !FOLDER_PREVIEW_TOKEN.test(payload.token))
        throw new InvalidProjectHeadInputError('Invalid preview token');
      const token = payload.token;
      if (snapshots.lookup(request.projectId, token) === undefined)
        return Promise.resolve({ kind: 'unavailable' });
      return inSession(request, false, (_session, database) => {
        const snapshot = snapshots.lookup(request.projectId, token);
        const state = readSavedProjectLifecycleFromDatabase(database, request.projectId);
        if (snapshot === undefined || state.kind !== 'found' || state.state !== 'active') return { kind: 'unavailable' };
        const assets = state.head.bundle.visual.assets;
        const asset = Object.hasOwn(assets, snapshot.assetId) ? assets[snapshot.assetId] : undefined;
        if(asset===undefined){
          // A previously verified owned draft may be absent from the saved head
          // until save, or after undo. It never grants a different asset identity.
          if(!snapshot.verifiedDraft||! /^(?:folder-replacement-[a-f0-9]{16}|folder-import-[a-f0-9]{32})$/u.test(snapshot.assetId))
            return {kind:'unavailable'};
        }else{
          if (asset.id !== snapshot.assetId || asset.sha256 !== snapshot.sha256 ||
              asset.bytes !== snapshot.bytes || asset.originalIdentity?.state === 'unresolved-import' ||
              asset.kind!==snapshot.assetKind || !['audio','video','image'].includes(asset.kind)) return { kind: 'unavailable' };
          const mime = asset.descriptor?.mimeType;
          const currentMime = typeof mime === 'string' && /^[a-z]+\/[a-z0-9.+-]+$/iu.test(mime) &&
            mime.toLowerCase().startsWith(asset.kind + '/') ? mime : 'application/octet-stream';
          if (currentMime !== snapshot.mimeType) return { kind: 'unavailable' };
        }
        return { kind: 'stream-access', token, path: snapshot.path, sha256: snapshot.sha256,
          bytes: snapshot.bytes, mimeType: snapshot.mimeType };
      });
    },
    'media.preview.release': async request => {
      const payload = request.payload as { token?: unknown } | null;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
          Object.keys(payload).length !== 1 || typeof payload.token !== 'string' || !FOLDER_PREVIEW_TOKEN.test(payload.token))
        throw new InvalidProjectHeadInputError('Invalid preview token');
      return { kind: await snapshots.release(request.projectId, payload.token) ? 'released' : 'pending' };
    },
    'media.import.inspect': request => {
      const p=request.payload;
      if(typeof p!=='object'||p===null||Array.isArray(p)||Object.keys(p).length!==0)throw new InvalidProjectHeadInputError('Invalid folder import inspection');
      return inSession(request,false,(_session,db)=>{
        const state=readSavedProjectLifecycleFromDatabase(db,request.projectId);
        return state.kind==='found'&&state.state==='active'?{kind:'ready',revision:state.head.revision}:{kind:'unavailable'};
      });
    },
    'media.recovery': request => {
      const payload=parseFolderRecoveryRequest(request.payload);
      if (payload===undefined) throw new InvalidProjectHeadInputError('Invalid folder recovery request');
      if (payload.action==='append') return recovery.append(request.projectId,payload);
      if (payload.action==='abort') return recovery.abort(request.projectId,payload.token);
      if (payload.action==='begin'||payload.action==='begin-replacement'||payload.action==='begin-import') return inSession(request,false,(session,db)=>recovery.begin(session.handle,db,payload));
      return inSession(request,true,(session,db)=>recovery.finish(session.handle,db,payload.token));
    },
    'media.restore-original': request => {
      const restore = parseFolderRestoreRequest(request.payload);
      if (restore === undefined) throw new InvalidProjectHeadInputError('Invalid folder restore');
      return inSession(request, true, (session, database) => restoreFolderOriginal(session.handle, database, restore));
    },
    'media.import-replacement': request => {
      const replacement = parseFolderReplacementRequest(request.payload);
      if (replacement === undefined) throw new InvalidProjectHeadInputError('Invalid folder replacement');
      return inSession(request, true, (session, database) => importFolderReplacement(session.handle, database, replacement));
    },
    'head.inspect': request => inSession(request, false, (_session, database) => {
      const state = readSavedProjectLifecycleFromDatabase(database, request.projectId);
      return state.kind === 'found' ? { kind: 'found', revision: state.head.revision } : { kind: state.kind };
    }),
    'head.commit': request => { const commit = commitRequest(request); return inSession(request, true, session => session.heads!.commit(commit)); },
    'head.commit-with-undo': request => { const commit = commitRequest(request); return inSession(request, true, session => session.heads!.commitWithUndo(commit)); },
    'head.receipt': request => { const commit = commitRequest(request); return inSession(request, false, (_session, database) => readProjectHeadRequestFromDatabase(database, commit)); },
    'head.retire': request => { const commit = commitRequest(request); return inSession(request, true, session => session.heads!.retireApproved(commit)); },
    'head.purge': async request => {
      const value = request.payload;
      if (typeof value !== 'object' || value === null || Array.isArray(value))
        throw new InvalidProjectHeadInputError('Invalid purge');
      const data = value as Record<string, unknown>;
      if ((data.expectedRevision !== null && typeof data.expectedRevision !== 'string') ||
          (data.expectedLifecycleGeneration !== undefined &&
           (!Number.isSafeInteger(data.expectedLifecycleGeneration) || (data.expectedLifecycleGeneration as number) < 0)))
        throw new InvalidProjectHeadInputError('Invalid purge');
      // A database-head purge is not whole-folder permanent deletion. Keep
      // all owned media, history and recovery records intact until a reviewed
      // folder lifecycle operation is available. Do not open a writable folder.
      const disposition = catalog.projectDisposition(request.projectId);
      if (disposition.kind === 'pending') throw new ProjectFolderServiceError('recovery');
      if (disposition.kind === 'bound') throw new ProjectFolderServiceError('folder-purge-unsupported');
      if (sessions.has(request.projectId)) throw new ProjectFolderServiceError('changed');
      return { kind: 'unbound' };
    },
    'lifecycle.read': request => inSession(request, false, (_session, database) => {
      const state = readSavedProjectLifecycleFromDatabase(database, request.projectId);
      if (state.kind !== 'found') return state;
      const { head, ...rest } = state;
      return { ...rest, headRevision: head.revision };
    }),
    'lifecycle.transition': request => inSession(request, true, session => {
      const value = request.payload;
      if (typeof value !== 'object' || value === null || Array.isArray(value) ||
          (value as Record<string, unknown>).projectId !== request.projectId) throw new Error('Invalid identity');
      return session.heads!.transitionProjectLifecycle(
        value as Parameters<SqliteProjectHeadStore['transitionProjectLifecycle']>[0],
      );
    }),
    'document.read': request => inSession(request, false, (_session, database) => {
      const value = request.payload;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid document request');
      const revisionId = (value as Record<string, unknown>).revisionId;
      if (revisionId !== undefined && typeof revisionId !== 'string') throw new Error('Invalid revision');
      const table = database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_documents'").get();
      return table === undefined ? undefined : new SqliteProjectDocumentStore(database, () => new Date().toISOString())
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
    'shutdown': async () => {

      const cleaned = await snapshots.releaseAll();
      const recovered = await recovery.abortAll();
      await closeProjectFolderSessions(sessions, () => catalog.close());
      if (!cleaned || !recovered) throw new ProjectFolderServiceError('io');
      return { kind: 'closed' };
    },
    'close': async request => {
      const cleaned = await snapshots.releaseProject(request.projectId);
      const recovered = await recovery.abortProject(request.projectId);
      const session = sessions.get(request.projectId);
      if (session !== undefined) {
        let headClosed = true;
        try { session.heads?.close(); } catch { headClosed = false; }
        await session.handle.close();
        sessions.delete(request.projectId);
        if (!headClosed) throw new ProjectFolderServiceError('io');
      }
      if (!cleaned || !recovered) throw new ProjectFolderServiceError('io');
      return { kind: 'closed' };
    },
    'duplicate': async request => {
      const duplicate = parseFolderDuplicateRequest(request.payload);
      if (!duplicate || duplicate.sourceProjectId !== request.projectId)
        throw new InvalidProjectHeadInputError('Invalid folder duplicate request');
      return duplicateSavedFolder({ catalog, catalogPath: config.catalogPath, projectsRoot: config.projectsRoot,
        scratchRoot: config.previewScratchRoot,
        openBound: async projectId => (await getSession(projectId, false))?.handle,
      }, duplicate);
    },
    'create': async request => {
      const payload = request.payload;
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload))
        throw new Error('Invalid create request');
      const value = payload as Record<string, unknown>;
      if (Object.keys(value).length !== 2 || !Object.hasOwn(value, 'title') || !Object.hasOwn(value, 'commit') ||
          typeof value.title !== 'string' || value.title.trim() !== value.title || value.title.length === 0 ||
          value.title.length > 255 || /[\u0000-\u001f]/u.test(value.title) ||
          typeof value.commit !== 'object' || value.commit === null || Array.isArray(value.commit) ||
          (value.commit as Record<string, unknown>).projectId !== request.projectId)
        throw new InvalidProjectHeadInputError('Invalid create request');
      const commit = commitRequest({ ...request, payload: value.commit });
      if (commit.expectedRevision !== null || commit.bundle.timeline.id !== request.projectId ||
          commit.bundle.visual.id !== request.projectId || commit.bundle.visual.title !== value.title ||
          commit.bundle.lookInstances.id !== request.projectId)
        throw new InvalidProjectHeadInputError('Invalid project binding');
      const root = resolve(config.projectsRoot);
      if (await realpath(dirname(root)) !== dirname(root)) throw new ProjectFolderServiceError('unsafe-path');
      try { await mkdir(root); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const rootInfo = await lstat(root);
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || await realpath(root) !== root)
        throw new ProjectFolderServiceError('unsafe-path');
      const result = await createFolderProject({
        catalogPath: config.catalogPath, projectsRoot: config.projectsRoot, title: value.title, commit,
      });
      const cleanup = result.cleanupWarning === true ? { cleanupWarning: true } : {};
      if (!result.ok) return { kind: 'error', code: result.code, message: result.message, ...(result.recovery === undefined ? {} : { recovery: result.recovery }), ...cleanup };
      return { kind: 'created', ...result.value, ...cleanup };
    },  });
  return { dispatch, cancelPreviewPreparation: () => previewCancellation.abort() };
}

/** Package-only worker runtime. Synchronous source verification must never
 * occupy the folder worker responsible for draining admitted media writes. */
export function createProjectFolderPackageWorkerRuntime(config: WorkerConfiguration) {
  const packages = createFolderPackagePublication(config);
  const dispatch = createProjectFolderWorkerDispatcher({
    'package.prepare': async request => prepareSelectedFolderPackage(request),
    'package.verify': async request => packages.verify(request),
    'package.publish': request => packages.publish(request),
    'shutdown': async () => {
      packages.clear();
      return { kind: 'closed' };
    },
  });
  return { dispatch, cancelPreviewPreparation: () => undefined };
}

if (!isMainThread && parentPort !== null) {
  const config = workerData as WorkerConfiguration;
  if (typeof config?.catalogPath !== 'string' || typeof config?.projectsRoot !== 'string')
    throw new Error('Invalid worker configuration');
  const runtime = workerData.packageOnly === true
    ? createProjectFolderPackageWorkerRuntime(config)
    : createProjectFolderWorkerRuntime(config);
  parentPort.on('message', (message: unknown) => {
    if (typeof message === 'object' && message !== null && !Array.isArray(message) &&
        Object.keys(message).length === 1 && (message as { kind?: unknown }).kind === 'cancel-preview-preparation') {
      runtime.cancelPreviewPreparation();
      return;
    }
    void runtime.dispatch(message).then(response => {
      if (response !== undefined) parentPort!.postMessage(response);
    });
  });
}
