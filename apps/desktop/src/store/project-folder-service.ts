import { randomBytes, randomUUID } from 'node:crypto';
import type { FolderDuplicateRequest } from '@joy-media/project-persistence';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { localMediaResponse } from '../main/local-media-response.js';
import { FOLDER_PREVIEW_TOKEN, FOLDER_PREVIEW_MAX_STREAMS, type FolderPreviewIdentity } from './project-folder-preview-snapshots.js';
import { MAX_FOLDER_PREVIEW_BYTES } from './project-folder-preview.js';
import { RECOVERY_TOKEN, type FolderRecoveryBegin, type FolderRecoveryRequest } from './project-folder-recovery.js';
import { MAX_FOLDER_ORIGINAL_BYTES } from '@joy-media/project-persistence/desktop';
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
  readonly operation: ProjectFolderOperation;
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

  constructor(private readonly worker: Worker, private readonly shutdownTimeoutMs = 10_000,
    private readonly disposePreviewScratch?: () => Promise<void>) {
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
      this.pending.set(request.requestId, { operation, resolve, reject });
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
    // Trusted parent control message bypasses the per-project work queue.
    // It cancels only read-only preview preparation, not saved-head writes.
    if ([...this.pending.values()].some(p => p.operation === 'media.preview')) {
      try { this.worker.postMessage({ kind: 'cancel-preview-preparation' }); }
      catch { /* ordinary drain/termination and scratch cleanup still run */ }
    }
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
        // The main process owns the isolated scratch root and can clean it even
        // if preparation outlives the normal worker drain deadline. Never remove
        // it until termination is confirmed.
        try {
          await bounded(this.worker.terminate());
          await this.disposePreviewScratch?.();
        } catch (error) {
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
  const previewScratchRoot = mkdtempSync(join(realpathSync(tmpdir()), 'joy-folder-preview-run-'));
  try {
    const worker = new Worker(new URL('./project-folder-worker.js', import.meta.url),
      { workerData: { ...config, previewScratchRoot } });
    return new ProjectFolderWorkerClient(worker, 10_000, () => rm(previewScratchRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  } catch (error) {
    rmSync(previewScratchRoot, { recursive: true, force: true });
    throw error;
  }
}

/** Own a separate package-only thread. Its source reads cannot stall recovery
 * writes in the ordinary folder worker. The controller serializes admitted
 * package publication against package verification; shutdown is bounded. */
export function startProjectFolderPackageWorker(config: {
  readonly catalogPath: string;
  readonly projectsRoot: string;
}): ProjectFolderWorkerClient {
  const worker = new Worker(new URL('./project-folder-worker.js', import.meta.url),
    { workerData: { ...config, packageOnly: true } });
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
        case 'folder-purge-unsupported':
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
  // URLs name logical capabilities for this renderer lifetime. At most eight
  // private worker snapshots are resident; an idle one can be discarded and
  // recreated on demand without invalidating its consumer's saved URL.
  type Stream = FolderPreviewIdentity & {
    projectId: string; assetId: string; controller: AbortController;
    readers: Set<Promise<void>>; workerToken?: string; touched: number;
    draft?: import('./project-folder-preview.js').FolderPreviewRequest['draft'];
  };
  const streams = new Map<string, Stream>();
  type Recovery = { projectId: string; request: FolderRecoveryBegin; busy: boolean; revoked: boolean; finalizing: boolean };
  const recoveries = new Map<string,Recovery>();
  const recoveryPublications = new Set<Promise<unknown>>();
  let recoveryClosing = false;
  const waitForRecoveryPublications = async (): Promise<void> => {
    recoveryClosing=true;
    // Publication has already been submitted. A normal quit must not use the
    // generic worker drain timeout to interrupt an in-progress original import.
    await Promise.allSettled([...recoveryPublications]);
  };
  const epochs = new Map<string, number>();
  const closingProjects = new Set<string>();
  const drain = async (stream: Stream) => {
    stream.controller.abort();
    await Promise.all(stream.readers);
  };
  let stopped = false;
  let rendererEpoch = 0;
  let clock = 0;
  // Only admission/access/release use this application-level queue. A quit
  // does not wait here for a large verification; worker shutdown owns its
  // deadline and disposes its private scratch after termination.
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  };
  const object = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const releaseWorker = async (projectId: string, token: string): Promise<boolean> => {
    try {
      const response = await client.request(projectId, 'media.preview.release', { token });
      return response.ok && object(response.value) && response.value.kind === 'released';
    } catch { return false; }
  };
  const abortRecovery = async (projectId: string, token: string): Promise<unknown> => {
    const recovery = recoveries.get(token);
    if (recovery === undefined) return { kind: 'discarded' };
    if (recovery.projectId !== projectId || recovery.finalizing) return { kind: 'unavailable' };
    recovery.revoked = true;
    try {
      const result=await client.request(projectId,'media.recovery',{action:'abort',token});
      if(result.ok && object(result.value) && result.value.kind==='discarded') {
        recoveries.delete(token);
        return {kind:'discarded'};
      }
    } catch { /* retain the unconfirmed cleanup for close/shutdown */ }
    return {kind:'unavailable',cleanupWarning:true};
  };
  const ensureRoom = async (): Promise<boolean> => {
    const residents = [...streams].filter(([, stream]) => stream.workerToken !== undefined);
    if (residents.length < FOLDER_PREVIEW_MAX_STREAMS) return true;
    // Prefer revoked readers whose earlier cleanup was unconfirmed; otherwise
    // evict the least recently used idle snapshot, not an active response.
    const idle = residents.filter(([, stream]) => stream.readers.size === 0)
      .sort(([, a], [, b]) => Number(b.controller.signal.aborted) - Number(a.controller.signal.aborted) || a.touched - b.touched);
    for (const [token, stream] of idle) {
      if (!await releaseWorker(stream.projectId, stream.workerToken!)) continue;
      delete stream.workerToken;
      if (stream.controller.signal.aborted) streams.delete(token);
      return true;
    }
    return false;
  };
  const unpack = (response: ProjectFolderWorkerResponse): unknown => {
    if (!response.ok || !object(response.value)) return { kind: 'unavailable' };
    if (response.value.kind === 'unbound') return { kind: 'unbound' };
    return response.value.kind === 'bound' ? response.value.value : { kind: 'unavailable' };
  };
  const verified = (value: unknown): value is Record<string, unknown> & FolderPreviewIdentity & { kind: 'stream'; token: string } =>
    object(value) && value.kind === 'stream' && typeof value.token === 'string' && FOLDER_PREVIEW_TOKEN.test(value.token) &&
    typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(value.sha256) &&
    typeof value.bytes === 'number' && Number.isSafeInteger(value.bytes) &&
    value.bytes > MAX_FOLDER_PREVIEW_BYTES && value.bytes <= MAX_FOLDER_ORIGINAL_BYTES &&
    typeof value.mimeType === 'string' && /^[a-z]+\/[a-z0-9.+-]+$/iu.test(value.mimeType);
  const release = async (projectId: string, token: string): Promise<unknown> => {
    const stream = streams.get(token);
    if (stream === undefined) return { kind: 'released' };
    if (stream.projectId !== projectId) return { kind: 'pending' };
    // Synchronous abort prevents further reads even if preparation is queued.
    stream.controller.abort();
    return serialize(async () => {
      await drain(stream);
      if (stream.workerToken !== undefined && !await releaseWorker(projectId, stream.workerToken))
        return { kind: 'pending' };
      streams.delete(token);
      return { kind: 'released' };
    });
  };
  const invalidateProject = async (projectId: string) => {
    epochs.set(projectId, (epochs.get(projectId) ?? 0) + 1);
    const owned = [...streams].filter(([, stream]) => stream.projectId === projectId);
    await Promise.all(owned.map(([, stream]) => drain(stream)));
  };
  return {
    async servePreview(request: Request): Promise<Response> {
      const unavailable = () => new Response(null, { status: 404 });
      try {
        const url = new URL(request.url);
        const match = /^\/_joy-folder-preview\/([a-f0-9]{48})$/u.exec(url.pathname);
        if (stopped || url.protocol !== 'joy-media-app:' || url.hostname !== 'renderer' ||
            url.username || url.password || url.port || url.search || url.hash || !match) return unavailable();
        const token = match[1]!;
        const stream = streams.get(token);
        if (stream === undefined || stream.controller.signal.aborted) return unavailable();
        if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
        return await serialize(async () => {
          const valid = () => !stopped && streams.get(token) === stream && !stream.controller.signal.aborted && !request.signal.aborted;
          if (!valid()) return unavailable();
          if (stream.workerToken === undefined) {
            if (!await ensureRoom() || !valid()) return unavailable();
            const value = unpack(await client.request(stream.projectId, 'media.preview', { assetId: stream.assetId, mode: 'stream', ...(stream.draft===undefined?{}:{draft:stream.draft}) }));
            if (!verified(value)) return unavailable();
            if (!valid() || value.sha256 !== stream.sha256 || value.bytes !== stream.bytes || value.mimeType !== stream.mimeType) {
              await releaseWorker(stream.projectId, value.token);
              return unavailable();
            }
            stream.workerToken = value.token;
          }
          const workerToken = stream.workerToken;
          const reply = await client.request(stream.projectId, 'media.preview.access', { token: workerToken });
          const value = unpack(reply);
          if (!valid() || !object(value) || value.kind !== 'stream-access' || value.token !== workerToken ||
              value.sha256 !== stream.sha256 || value.bytes !== stream.bytes || value.mimeType !== stream.mimeType ||
              typeof value.path !== 'string' || !isAbsolute(value.path)) return unavailable();
          if (stream.readers.size >= 8) return new Response(null, { status: 429 });
          stream.touched = ++clock;
          return localMediaResponse(value.path, stream.mimeType, request.method, request.headers.get('range'),
            { expectedBytes: stream.bytes, signal: AbortSignal.any([stream.controller.signal, request.signal]),
              onReader: closed => {
                stream.readers.add(closed);
                void closed.then(() => stream.readers.delete(closed));
              } });
        });
      } catch { return unavailable(); }
    },
    releasePreview: release,
    /** Revoke the previous renderer lifetime, including replies not yet delivered. */
    async revokePreviewStreams(): Promise<void> {
      rendererEpoch++;
      const owned = [...streams];
      const transfers=[...recoveries];
      await Promise.all([
        ...owned.map(([token, stream]) => release(stream.projectId, token)),
        ...transfers.filter(([,recovery])=>!recovery.finalizing).map(([token, recovery])=>abortRecovery(recovery.projectId,token)),
      ]);
    },
    async stopPreviewStreams(): Promise<void> {
      stopped = true;
      rendererEpoch++;
      await Promise.all([...streams.values()].map(drain));
      streams.clear();
    },
    async duplicate(request: FolderDuplicateRequest): Promise<unknown> {
      if (stopped || recoveryClosing || closingProjects.has(request.sourceProjectId)) return undefined;
      const response = await client.request(request.sourceProjectId, 'duplicate', request);
      return response.ok ? response.value : undefined;
    },
    async create(title: string, request: Parameters<ProjectHeadPort['commit']>[0]): Promise<unknown> {
      const response = await client.request(request.projectId, 'create', { title, commit: request });
      if (!response.ok) return { kind: 'error', code: response.code };
      return response.value;
    },
    async preview(projectId: string, request: import('./project-folder-preview.js').FolderPreviewRequest): Promise<unknown> {
      const epoch = epochs.get(projectId) ?? 0;
      const renderer = rendererEpoch;
      const valid = () => !stopped && !closingProjects.has(projectId) && renderer === rendererEpoch &&
        (epochs.get(projectId) ?? 0) === epoch;
      if (!valid()) return { kind: 'unavailable' };
      if (request.mode !== 'stream') return unpack(await client.request(projectId, 'media.preview', request));
      return serialize(async () => {
        if (!valid()) return { kind: 'unavailable' };
        if (streams.size >= 10_000 || !await ensureRoom()) {
          // A full native preview cache cannot change the storage disposition
          // of another asset. Probe the trusted route without admitting a
          // resident snapshot, and preserve only explicit fallback outcomes.
          if (!valid()) return { kind: 'unavailable' };
          const disposition = unpack(await client.request(projectId, 'media.preview', { assetId: request.assetId, mode: 'probe-stream', ...(request.draft===undefined?{}:{draft:request.draft}) }));
          return valid() && object(disposition) && (disposition.kind === 'unbound' || disposition.kind === 'not-declared')
            ? { kind: disposition.kind } : { kind: 'unavailable' };
        }
        if (!valid()) return { kind: 'unavailable' };
        const value = unpack(await client.request(projectId, 'media.preview', request));
        if (!verified(value)) return value;
        if (!valid()) {
          await releaseWorker(projectId, value.token);
          return { kind: 'unavailable' };
        }
        const token = randomBytes(24).toString('hex');
        streams.set(token, { projectId, assetId: request.assetId, sha256: value.sha256, bytes: value.bytes,
          mimeType: value.mimeType, workerToken: value.token, touched: ++clock, controller: new AbortController(), readers: new Set(),
          ...(request.draft===undefined?{}:{draft:{...request.draft}}) });
        return { kind: 'stream', token, sha256: value.sha256, bytes: value.bytes, mimeType: value.mimeType };
      });
    },
    hasRecoveryPublication(): boolean { return recoveryPublications.size>0; },
    waitForRecoveryPublications,
    async inspectImport(projectId:string):Promise<unknown> {
      if(stopped||recoveryClosing||closingProjects.has(projectId))return {kind:'unavailable'};
      try { const response=await client.request(projectId,'media.import.inspect',{});
        if(!response.ok||!object(response.value))return {kind:'unavailable'};
        if(response.value.kind==='unbound')return {kind:'unbound'};
        if(response.value.kind!=='bound')return {kind:'unavailable'};
        const result=response.value.value;
        return object(result)&&result.kind==='ready'&&typeof result.revision==='string'&&result.revision.length>0&&result.revision.length<=256
          ?{kind:'ready',revision:result.revision}:{kind:'unavailable'};
      } catch{return {kind:'unavailable'};}
    },
    async restoreStream(projectId:string, request:FolderRecoveryRequest,mode:boolean|'import'=false):Promise<unknown> {
      const scope=(action:FolderRecoveryBegin['action']):boolean|'import'=>action==='begin-import'?'import':action==='begin-replacement';
      if(request.action==='begin'||request.action==='begin-replacement'||request.action==='begin-import'){
        if(scope(request.action)!==mode)return {kind:'unavailable'};
      }else{
        const existing=recoveries.get(request.token);
        if(existing!==undefined&&scope(existing.request.action)!==mode)return {kind:'unavailable'};
      }
      if(request.action==='abort')return abortRecovery(projectId,request.token);
      if(stopped || recoveryClosing || closingProjects.has(projectId))return {kind:'unavailable'};
      if(request.action==='begin'||request.action==='begin-replacement'||request.action==='begin-import') {
        const epoch=epochs.get(projectId)??0, renderer=rendererEpoch;
        let value:unknown;
        try {
          const response=await client.request(projectId,'media.recovery',request);
          if(!response.ok)return {kind:'unavailable',cleanupWarning:true};
          value=unpack(response);
        } catch { return {kind:'unavailable',cleanupWarning:true}; }
        if(!object(value))return {kind:'unavailable',cleanupWarning:true};
        if(value.kind==='stale')return {kind:'stale'};
        if(value.kind!=='begun' || typeof value.token!=='string' || !RECOVERY_TOKEN.test(value.token))
          return {kind:'unavailable',...(value.cleanupWarning===true||value.kind==='begun'?{cleanupWarning:true}:{})};
        const token=value.token;
        if(recoveries.has(token))return {kind:'unavailable'};
        recoveries.set(token,{projectId,request,busy:false,revoked:false,finalizing:false});
        if(stopped || recoveryClosing || closingProjects.has(projectId) || epoch!==(epochs.get(projectId)??0) || renderer!==rendererEpoch ||
            value.revision!==request.expectedRevision || value.sha256!==request.sha256 || value.bytes!==request.bytes ||
            value.replacementId!==(request.action==='begin-replacement'?request.replacementId:undefined)||
            value.assetId!==(request.action==='begin-import'?request.assetId:undefined)) {
          const cleanup=await abortRecovery(projectId,token);
          return {kind:'unavailable',...(object(cleanup)&&cleanup.kind==='discarded'?{}:{cleanupWarning:true})};
        }
        return {kind:'begun',token,revision:request.expectedRevision,sha256:request.sha256,bytes:request.bytes,
          ...(request.action==='begin-replacement'?{replacementId:request.replacementId}:request.action==='begin-import'?{assetId:request.assetId}:{})};
      }
      const recovery=recoveries.get(request.token);
      if(!recovery || recovery.projectId!==projectId || recovery.revoked || recovery.busy)return {kind:'unavailable'};
      recovery.busy=true;
      const finishing=request.action==='finish';
      recovery.finalizing=finishing;
      let settlePublication: (()=>void)|undefined;
      let publication: Promise<unknown>|undefined;
      if(finishing){
        publication=new Promise<void>(resolve=>{settlePublication=resolve;});
        recoveryPublications.add(publication);
      }
      try {
        const response=await client.request(projectId,'media.recovery',request);
        if(finishing) recovery.revoked=true;
        const bound=response.ok&&object(response.value)&&response.value.kind==='bound';
        const value=request.action==='finish'?bound?response.value.value:undefined:response.ok?response.value:undefined;
        if(!object(value)){
          if(finishing){
            recovery.finalizing=false;
            // The outcome remains unknown. Abort discards staging only, never
            // published original bytes, and is attempted after the finish reply.
            const cleanup=await abortRecovery(projectId,request.token);
            return {kind:'unavailable',...(object(cleanup)&&cleanup.kind==='discarded'?{}:{cleanupWarning:true})};
          }
          return {kind:'unavailable'};
        }
        if(request.action==='append') {
          if(!recovery.revoked && value.kind==='appended' && typeof value.nextOffset==='number' &&
              Number.isSafeInteger(value.nextOffset) && value.nextOffset>request.offset && value.nextOffset<=recovery.request.bytes)
            return {kind:'appended',nextOffset:value.nextOffset};
          return {kind:'unavailable',...(value.cleanupWarning===true?{cleanupWarning:true}:{})};
        }
        const warning=value.cleanupWarning===true?{cleanupWarning:true}:{};
        if(value.cleanupWarning!==true && (value.kind==='restored'||value.kind==='imported'||value.kind==='added'||value.kind==='stale'||value.kind==='unavailable'))
          recoveries.delete(request.token);
        if(value.revision===recovery.request.expectedRevision && value.sha256===recovery.request.sha256 && value.bytes===recovery.request.bytes) {
          if(recovery.request.action==='begin-import'&&value.kind==='added'&&value.assetId===recovery.request.assetId)
            return {kind:'added',revision:value.revision,sha256:value.sha256,bytes:value.bytes,assetId:value.assetId,...warning};
          if(recovery.request.action==='begin'&&value.kind==='restored')
            return {kind:'restored',revision:value.revision,sha256:value.sha256,bytes:value.bytes,...warning};
          if(recovery.request.action==='begin-replacement'&&value.kind==='imported'&&value.replacementId===recovery.request.replacementId)
            return {kind:'imported',revision:value.revision,sha256:value.sha256,bytes:value.bytes,replacementId:value.replacementId,...warning};
        }
        return {kind:value.kind==='stale'?'stale':'unavailable',...warning};
      } catch {
        if(finishing){
          recovery.finalizing=false;
          recovery.revoked=true;
          const cleanup=await abortRecovery(projectId,request.token);
          return {kind:'unavailable',...(object(cleanup)&&cleanup.kind==='discarded'?{}:{cleanupWarning:true})};
        }
        return {kind:'unavailable'};
      } finally {
        recovery.busy=false;
        recovery.finalizing=false;
        if(publication!==undefined)recoveryPublications.delete(publication);
        settlePublication?.();
      }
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
      if (closingProjects.has(projectId)) return { kind: 'pending' };
      closingProjects.add(projectId);
      for(const recovery of recoveries.values()) if(recovery.projectId===projectId)recovery.revoked=true;
      try {
        await invalidateProject(projectId);
        return await serialize(async () => {
          const response = await client.request(projectId, 'close', {});
          if (!response.ok) return { kind: 'error', code: response.code };
          for (const [token, stream] of streams) if (stream.projectId === projectId) streams.delete(token);
          for(const [token,recovery] of recoveries)if(recovery.projectId===projectId)recoveries.delete(token);
          return response.value;
        });
      } finally { closingProjects.delete(projectId); }
    },
  };
}
