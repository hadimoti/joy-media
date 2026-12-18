import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  validateArtifactContentRef,
  validateArtifactProvenance,
  validateAuthoredSpeedSources,
  validateCreativeArtifact,
  validateJoyProjectV1,
  validateLookInstancesDocument,
  validateSpikeProject,
  validateWorkflowGraph,
} from '@joy-media/project-schema';

const MAX_PROJECT_HEAD_JSON_BYTES = 32 * 1024 * 1024;

export interface ProjectHeadWriteRequest {
  readonly version: 1;
  readonly projectId: string;
  readonly requestKey: string;
  readonly expectedRevision: string | null;
  readonly policyDigest: string;
  readonly operationDigest: string;
  readonly bundle: ProjectDocumentBundle;
}

export interface ProjectHeadReceipt {
  readonly projectId: string;
  readonly baseRevision: string | null;
  readonly resultingRevision: string;
}

export interface ProjectHeadTransport {
  get(projectId: string): Promise<unknown>;
  put(request: ProjectHeadWriteRequest): Promise<unknown>;
}

/** One durable request may be unresolved per project. stage must not replace one. */
export interface PendingProjectHeadStore {
  read(projectId: string): Promise<string | undefined>;
  stage(projectId: string, serializedRequest: string): Promise<boolean>;
  remove(projectId: string, expectedSerializedRequest: string): Promise<boolean>;
}

export type ProjectHeadReadResult =
  | {
      readonly kind: 'found';
      readonly projectId: string;
      readonly revision: string;
      readonly bundle: ProjectDocumentBundle;
    }
  | { readonly kind: 'missing'; readonly projectId: string }
  | { readonly kind: 'error'; readonly reason: 'transport' | 'invalid-response' };

export type ProjectHeadSaveResult =
  | { readonly kind: 'saved'; readonly receipt: ProjectHeadReceipt }
  | { readonly kind: 'stale'; readonly currentRevision: string | null }
  | { readonly kind: 'trashed' }
  | { readonly kind: 'request-conflict' }
  | {
      readonly kind: 'pending';
      readonly reason: 'transport' | 'invalid-response' | 'unresolved-request' | 'local-error';
    }
  | { readonly kind: 'local-error' }
  | { readonly kind: 'nothing-pending' }
  | { readonly kind: 'cancelled' };

export interface ProjectHeadDetailedOutcome {
  /** Present only when a valid normalized request was constructed or recovered. */
  readonly request?: ProjectHeadWriteRequest;
  readonly result: ProjectHeadSaveResult;
}

export type ProjectHeadDispatchGuard = (request: ProjectHeadWriteRequest) => boolean;
export type ProjectHeadReceiptConfirmation = (
  request: ProjectHeadWriteRequest,
  receipt: ProjectHeadReceipt,
) => boolean | Promise<boolean>;
export type ProjectHeadReplayPreflight = (
  request: ProjectHeadWriteRequest,
) => boolean | Promise<boolean>;

export interface ProjectHeadClientOptions {
  readonly transport: ProjectHeadTransport;
  readonly store: PendingProjectHeadStore;
  readonly createRequestKey?: () => string;
}

export interface ProjectHeadIpcBridge {
  invoke(channel: string, payload?: unknown): Promise<unknown>;
}

export type DesktopProjectLifecycleRead =
  | {
      readonly kind: 'found';
      readonly state: 'active' | 'trashed';
      readonly revision: string;
      readonly generation: number;
    }
  | { readonly kind: 'missing' | 'purged' }
  | { readonly kind: 'error' };

export type DesktopProjectLifecycleTransition =
  | { readonly kind: 'saved'; readonly generation: number; readonly revision: string }
  | { readonly kind: 'stale' | 'request-conflict' | 'error' };

export async function readDesktopProjectLifecycle(
  bridge: ProjectHeadIpcBridge,
  projectId: string,
): Promise<DesktopProjectLifecycleRead> {
  if (!isProjectHeadProjectId(projectId)) return { kind: 'error' };
  try {
    const value: unknown = await bridge.invoke('desktop.media.project.lifecycle.get', {
      version: 1,
      projectId,
    });
    if (!isRecord(value) || value.version !== 1 || value.projectId !== projectId)
      return { kind: 'error' };
    if (value.kind === 'missing' || value.kind === 'purged') return { kind: value.kind };
    if (
      value.kind === 'found' &&
      (value.state === 'active' || value.state === 'trashed') &&
      isOpaqueString(value.headRevision, 256) &&
      Number.isSafeInteger(value.generation) &&
      (value.generation as number) >= 0
    )
      return {
        kind: 'found',
        state: value.state,
        revision: value.headRevision,
        generation: value.generation as number,
      };
  } catch {
    return { kind: 'error' };
  }
  return { kind: 'error' };
}

/** Require host confirmation even for an existing tombstone: a folder head
 * tombstone alone is not proof that the complete project was deleted. */
export async function confirmDesktopProjectPurge(
  bridge: ProjectHeadIpcBridge,
  projectId: string,
  lifecycle?: DesktopProjectLifecycleRead,
): Promise<void> {
  if (!isProjectHeadProjectId(projectId) || lifecycle?.kind === 'error')
    throw new Error('Could not verify the saved project lifecycle.');
  if (lifecycle?.kind === 'found' && lifecycle.state !== 'trashed')
    throw new Error('Move the saved project to Trash before permanently deleting it.');
  const result = await bridge.invoke('desktop.media.project.head.purge', {
    version: 1,
    projectId,
    expectedRevision: lifecycle?.kind === 'found' ? lifecycle.revision : null,
    ...(lifecycle?.kind === 'found' ? { expectedLifecycleGeneration: lifecycle.generation } : {}),
  });
  if (isRecord(result) && result.version === 1 && result.projectId === projectId) {
    if (result.kind === 'purged') return;
    if (result.kind === 'publication-in-progress')
      throw new Error('This project has a render that is publishing. Try again when it finishes.');
    if (result.kind === 'stale-lifecycle')
      throw new Error('The project was restored or changed. Refresh the Library before deleting.');
    if (result.kind === 'folder-purge-unsupported')
      throw new Error(
        'Permanent deletion of project folders is not supported by this Desktop build. No further deletion was performed.',
      );
  }
  throw new Error('Could not confirm deletion of the saved revision. Try again.');
}

export async function transitionDesktopProjectLifecycle(
  bridge: ProjectHeadIpcBridge,
  input: {
    readonly action: 'trash' | 'restore';
    readonly projectId: string;
    readonly expectedRevision: string;
    readonly expectedGeneration: number;
  },
): Promise<DesktopProjectLifecycleTransition> {
  if (!isProjectHeadProjectId(input.projectId) || !isOpaqueString(input.expectedRevision, 256))
    return { kind: 'error' };
  const requestKey = crypto.randomUUID();
  const scope = JSON.stringify({
    version: 1,
    action: input.action,
    projectId: input.projectId,
    expectedRevision: input.expectedRevision,
    expectedGeneration: input.expectedGeneration,
  });
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope));
    const operationDigest = `desktop-library.${input.action}.v1:${[...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('')}`;
    const value: unknown = await bridge.invoke('desktop.media.project.lifecycle.transition', {
      version: 1,
      ...input,
      requestKey,
      policyDigest: 'joy-media.desktop-library-lifecycle.v1',
      operationDigest,
    });
    if (!isRecord(value) || value.version !== 1) return { kind: 'error' };
    if (value.kind === 'stale' || value.kind === 'stale-lifecycle') return { kind: 'stale' };
    if (value.kind === 'request-conflict') return { kind: 'request-conflict' };
    const receipt = value.receipt;
    if (
      value.kind === 'saved' &&
      isRecord(receipt) &&
      receipt.projectId === input.projectId &&
      receipt.action === input.action &&
      receipt.baseRevision === input.expectedRevision &&
      receipt.resultingRevision === input.expectedRevision &&
      typeof receipt.replayed === 'boolean'
    )
      return {
        kind: 'saved',
        revision: input.expectedRevision,
        generation: input.expectedGeneration + 1,
      };
  } catch {
    return { kind: 'error' };
  }
  return { kind: 'error' };
}

export async function inspectDesktopProjectHead(
  bridge: ProjectHeadIpcBridge,
  projectId: string,
): Promise<
  { readonly kind: 'found'; readonly revision: string } | { readonly kind: 'missing' | 'purged' }
> {
  const value = await bridge.invoke('desktop.media.project.head.inspect', {
    version: 1,
    projectId,
  });
  if (isRecord(value) && value.version === 1 && value.projectId === projectId) {
    if (value.kind === 'found' && isOpaqueString(value.revision, 256)) {
      return { kind: 'found', revision: value.revision } as const;
    }
    if (value.kind === 'missing' || value.kind === 'purged') return { kind: value.kind };
  }
  throw new Error('Could not verify the saved revision.');
}

export type DesktopFolderCreateOutcome =
  | {
      readonly kind: 'created';
      readonly projectId: string;
      readonly revision: string;
      readonly replayed: boolean;
      readonly cleanupWarning?: true;
    }
  | {
      readonly kind: 'error';
      readonly code: string;
      readonly cleanupWarning?: true;
      readonly recovery?: {
        readonly path: string;
        readonly projectId: string;
        readonly operationId: string;
        readonly action: string;
      };
    }
  | { readonly kind: 'pending'; readonly projectId: string }
  | { readonly kind: 'location-unavailable' };

/** Retain the exact request on pending; the same request key and bytes reconcile a retry. */
export async function createDesktopFolderProject(
  bridge: ProjectHeadIpcBridge,
  title: string,
  request: ProjectHeadWriteRequest,
  locationToken?: string,
): Promise<DesktopFolderCreateOutcome> {
  const pending = { kind: 'pending', projectId: request.projectId } as const;
  if (
    !isProjectHeadProjectId(request.projectId) ||
    request.version !== 1 ||
    request.expectedRevision !== null ||
    title.trim() !== title ||
    title.length === 0 ||
    title.length > 255
  )
    return pending;
  try {
    const value: unknown = await bridge.invoke('desktop.media.project.folder.create', {
      version: 1,
      title,
      request,
      ...(locationToken === undefined ? {} : { locationToken }),
    });
    if (!isRecord(value) || value.version !== 1) return pending;
    if (value.kind === 'location-unavailable' && locationToken !== undefined)
      return { kind: 'location-unavailable' };
    if (
      value.kind === 'created' &&
      value.projectId === request.projectId &&
      isOpaqueString(value.revision, 256) &&
      typeof value.replayed === 'boolean'
    )
      return {
        kind: 'created',
        projectId: request.projectId,
        revision: value.revision,
        replayed: value.replayed,
        ...(value.cleanupWarning === true ? { cleanupWarning: true } : {}),
      };
    if (
      value.kind === 'error' &&
      typeof value.code === 'string' &&
      [
        'invalid-input',
        'exists',
        'missing',
        'wrong-project',
        'damaged',
        'busy',
        'changed',
        'unsafe-path',
        'read-only',
        'closed',
        'unsupported',
        'recovery',
        'io',
      ].includes(value.code)
    ) {
      const info = value.recovery;
      const recovery =
        isRecord(info) &&
        typeof info.path === 'string' &&
        info.path.length <= 4096 &&
        info.projectId === request.projectId &&
        typeof info.operationId === 'string' &&
        /^[a-f0-9]{64}$/u.test(info.operationId) &&
        typeof info.action === 'string' &&
        info.action.length <= 512
          ? {
              path: info.path,
              projectId: request.projectId,
              operationId: info.operationId,
              action: info.action,
            }
          : undefined;
      return {
        kind: 'error',
        code: value.code,
        ...(recovery === undefined ? {} : { recovery }),
        ...(value.cleanupWarning === true ? { cleanupWarning: true } : {}),
      };
    }
  } catch {
    /* preserve unresolved request for exact replay */
  }
  return pending;
}

export async function closeDesktopFolderProject(
  bridge: ProjectHeadIpcBridge,
  projectId: string,
): Promise<'closed' | 'pending'> {
  if (!isProjectHeadProjectId(projectId)) return 'pending';
  try {
    const value: unknown = await bridge.invoke('desktop.media.project.folder.close', {
      version: 1,
      projectId,
    });
    return isRecord(value) &&
      value.version === 1 &&
      value.kind === 'closed' &&
      value.projectId === projectId
      ? 'closed'
      : 'pending';
  } catch {
    return 'pending';
  }
}

/** Uses the trusted preload bridge's already-unwrapped versioned project-head DTOs. */
export function createDesktopProjectHeadTransport(
  bridge: ProjectHeadIpcBridge,
): ProjectHeadTransport {
  return {
    async get(projectId) {
      return bridge.invoke('desktop.media.project.head.get', { version: 1, projectId });
    },
    async put(request) {
      return bridge.invoke('desktop.media.project.head.put', request);
    },
  };
}

/** Renderer transport for the additive versioned desktop project-head routes. */
export class ProjectHeadClient {
  readonly #queues = new Map<string, Promise<void>>();
  readonly #createRequestKey: () => string;

  constructor(private readonly options: ProjectHeadClientOptions) {
    this.#createRequestKey = options.createRequestKey ?? (() => crypto.randomUUID());
  }

  async get(projectId: string): Promise<ProjectHeadReadResult> {
    if (!isProjectHeadProjectId(projectId)) return { kind: 'error', reason: 'invalid-response' };
    let response: unknown;
    try {
      response = await this.options.transport.get(projectId);
    } catch {
      return { kind: 'error', reason: 'transport' };
    }
    if (!isRecord(response) || response.version !== 1 || response.projectId !== projectId) {
      return { kind: 'error', reason: 'invalid-response' };
    }
    if (response.kind === 'missing') return { kind: 'missing', projectId };
    if (
      response.kind !== 'found' ||
      !isOpaqueString(response.revision, 256) ||
      !isProjectHeadBundle(response.bundle)
    ) {
      return { kind: 'error', reason: 'invalid-response' };
    }
    return {
      kind: 'found',
      projectId,
      revision: response.revision,
      bundle: response.bundle,
    };
  }

  /** Freezes the exact versioned request synchronously, then stages before any IPC call. */
  save(input: {
    readonly projectId: string;
    readonly expectedRevision: string | null;
    readonly bundle: ProjectDocumentBundle;
    readonly policyDigest: string;
    readonly operationDigest: string;
  }): Promise<ProjectHeadSaveResult> {
    return this.saveDetailed(input).then((outcome) => outcome.result);
  }

  saveDetailed(
    input: {
      readonly projectId: string;
      readonly expectedRevision: string | null;
      readonly bundle: ProjectDocumentBundle;
      readonly policyDigest: string;
      readonly operationDigest: string;
    },
    shouldDispatch: ProjectHeadDispatchGuard = () => true,
    confirmReceipt?: ProjectHeadReceiptConfirmation,
  ): Promise<ProjectHeadDetailedOutcome> {
    const projectId = input.projectId;
    let serializedRequest: string;
    try {
      if (
        !isProjectHeadProjectId(projectId) ||
        (input.expectedRevision !== null && !isOpaqueString(input.expectedRevision, 256)) ||
        !isOpaqueString(input.policyDigest, 256) ||
        !isOpaqueString(input.operationDigest, 256)
      )
        return Promise.resolve({ result: { kind: 'local-error' } });
      const request: ProjectHeadWriteRequest = {
        version: 1,
        projectId,
        requestKey: this.#createRequestKey(),
        expectedRevision: input.expectedRevision,
        policyDigest: input.policyDigest,
        operationDigest: input.operationDigest,
        bundle: input.bundle,
      };
      if (!isOpaqueString(request.requestKey, 256)) {
        return Promise.resolve({ result: { kind: 'local-error' } });
      }
      serializedRequest = JSON.stringify(request);
      if (!isStoredRequest(serializedRequest, projectId)) {
        return Promise.resolve({ result: { kind: 'local-error' } });
      }
    } catch {
      return Promise.resolve({ result: { kind: 'local-error' } });
    }
    const frozenRequest = JSON.parse(serializedRequest) as ProjectHeadWriteRequest;
    return this.#serialize(projectId, async () => {
      try {
        if (!(await this.options.store.stage(projectId, serializedRequest))) {
          return {
            request: frozenRequest,
            result: { kind: 'pending', reason: 'unresolved-request' },
          };
        }
      } catch {
        return { request: frozenRequest, result: { kind: 'local-error' } };
      }
      return {
        request: frozenRequest,
        result: await this.#send(projectId, serializedRequest, shouldDispatch, confirmReceipt),
      };
    });
  }

  /** Resends the durable bytes exactly; it never reads/rebases against a newer head. */
  resumePending(projectId: string): Promise<ProjectHeadSaveResult> {
    return this.resumePendingWithRequest(projectId).then((outcome) => outcome.result);
  }

  resumePendingWithRequest(
    projectId: string,
    shouldDispatch: ProjectHeadDispatchGuard = () => true,
    confirmReceipt?: ProjectHeadReceiptConfirmation,
    beforeReplay?: ProjectHeadReplayPreflight,
  ): Promise<ProjectHeadDetailedOutcome> {
    if (!isProjectHeadProjectId(projectId)) {
      return Promise.resolve({ result: { kind: 'local-error' } });
    }
    return this.#serialize(projectId, async () => {
      let bytes: string | undefined;
      try {
        bytes = await this.options.store.read(projectId);
      } catch {
        return { result: { kind: 'local-error' } };
      }
      if (bytes === undefined) return { result: { kind: 'nothing-pending' } };
      if (!isStoredRequest(bytes, projectId))
        return { result: { kind: 'pending', reason: 'invalid-response' } };
      const request = JSON.parse(bytes) as ProjectHeadWriteRequest;
      if (beforeReplay !== undefined) {
        try {
          if (!(await beforeReplay(request))) return { request, result: { kind: 'cancelled' } };
        } catch {
          return { request, result: { kind: 'cancelled' } };
        }
      }
      return {
        request,
        result: await this.#send(projectId, bytes, shouldDispatch, confirmReceipt),
      };
    });
  }

  #canContinue(check: ProjectHeadDispatchGuard, request: ProjectHeadWriteRequest): boolean {
    try {
      return check(request);
    } catch {
      return false;
    }
  }

  #send(
    projectId: string,
    serializedRequest: string,
    shouldDispatch: ProjectHeadDispatchGuard,
    confirmReceipt?: ProjectHeadReceiptConfirmation,
  ): Promise<ProjectHeadSaveResult> {
    let request: ProjectHeadWriteRequest;
    try {
      request = JSON.parse(serializedRequest) as ProjectHeadWriteRequest;
    } catch {
      return Promise.resolve({ kind: 'pending', reason: 'invalid-response' });
    }
    // Keep the final request-aware fence check and actual bridge call in one
    // synchronous continuation. No promise hop may open a writer-change gap.
    if (!this.#canContinue(shouldDispatch, request)) return Promise.resolve({ kind: 'cancelled' });
    let put: Promise<unknown>;
    try {
      put = this.options.transport.put(request);
    } catch {
      return Promise.resolve({ kind: 'pending', reason: 'transport' });
    }
    return Promise.resolve(put)
      .then(async (response) => {
        const result = validateProjectHeadWriteResponse(response, request);
        if (result.kind === 'saved') {
          if (confirmReceipt !== undefined) {
            try {
              if (!(await confirmReceipt(request, result.receipt)))
                return { kind: 'pending', reason: 'local-error' } as const;
            } catch {
              return { kind: 'pending', reason: 'local-error' } as const;
            }
          }
          try {
            // A false result means another exact request now owns the slot;
            // the accepted receipt remains valid and must not delete it.
            await this.options.store.remove(projectId, serializedRequest);
          } catch {
            return { kind: 'pending', reason: 'local-error' } as const;
          }
        }
        return result;
      })
      .catch(() => ({ kind: 'pending', reason: 'transport' }));
  }

  #serialize<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(projectId) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(projectId, tail);
    void tail.then(() => {
      if (this.#queues.get(projectId) === tail) this.#queues.delete(projectId);
    });
    return result;
  }
}

/** IndexedDB-backed single-record pending queue; no serialized project mirror in localStorage. */
export class IndexedDbPendingProjectHeadStore implements PendingProjectHeadStore {
  readonly #factory: IDBFactory | undefined;
  #database: Promise<IDBDatabase> | undefined;

  constructor(
    databaseName = 'joy-media-project-head-pending-v1',
    factory: IDBFactory | undefined = globalThis.indexedDB,
  ) {
    this.databaseName = databaseName;
    this.#factory = factory;
  }

  private readonly databaseName: string;

  #open(): Promise<IDBDatabase> {
    if (this.#database !== undefined) return this.#database;
    if (this.#factory === undefined) return Promise.reject(new Error('IndexedDB is unavailable'));
    this.#database = new Promise((resolve, reject) => {
      const request = this.#factory!.open(this.databaseName, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('pending')) {
          request.result.createObjectStore('pending', { keyPath: 'projectId' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
      request.onblocked = () => reject(new Error('IndexedDB open blocked'));
    });
    return this.#database;
  }

  async read(projectId: string): Promise<string | undefined> {
    const db = await this.#open();
    const tx = db.transaction('pending', 'readonly');
    const result = (await settleRequestAndTransaction(
      requestResult(tx.objectStore('pending').get(projectId)),
      transactionDone(tx),
    )) as { readonly projectId: string; readonly serializedRequest: string } | undefined;
    if (result === undefined) return undefined;
    if (result.projectId !== projectId || typeof result.serializedRequest !== 'string') {
      throw new Error('IndexedDB pending request is malformed');
    }
    return result.serializedRequest;
  }

  async stage(projectId: string, serializedRequest: string): Promise<boolean> {
    const db = await this.#open();
    const tx = db.transaction('pending', 'readwrite');
    const request = tx.objectStore('pending').add({ projectId, serializedRequest });
    try {
      await settleRequestAndTransaction(requestResult(request), transactionDone(tx));
      return true;
    } catch (error) {
      if (isConstraintError(error)) return false;
      throw error;
    }
  }

  async remove(projectId: string, expectedSerializedRequest: string): Promise<boolean> {
    const db = await this.#open();
    const tx = db.transaction('pending', 'readwrite');
    const store = tx.objectStore('pending');
    const request = store.get(projectId);
    const decision = new Promise<boolean>((resolve, reject) => {
      request.onsuccess = () => {
        try {
          const current = request.result as
            { readonly projectId: string; readonly serializedRequest: string } | undefined;
          const exactMatch = current?.serializedRequest === expectedSerializedRequest;
          if (exactMatch) store.delete(projectId);
          resolve(exactMatch);
        } catch (error) {
          reject(error);
        }
      };
      request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed'));
    });
    return settleRequestAndTransaction(decision, transactionDone(tx));
  }

  async close(): Promise<void> {
    if (this.#database !== undefined) (await this.#database).close();
  }
}

export function validateProjectHeadWriteResponse(
  response: unknown,
  request: ProjectHeadWriteRequest,
): ProjectHeadSaveResult {
  if (!isRecord(response) || response.version !== 1)
    return { kind: 'pending', reason: 'invalid-response' };
  if (
    response.kind === 'stale' &&
    isRevision(response.currentRevision) &&
    response.currentRevision !== request.expectedRevision
  ) {
    return { kind: 'stale', currentRevision: response.currentRevision };
  }
  if (response.kind === 'request-conflict') return { kind: 'request-conflict' };
  if (response.kind === 'trashed') return { kind: 'trashed' };
  if (
    response.kind === 'saved' &&
    isRecord(response.receipt) &&
    response.receipt.projectId === request.projectId &&
    response.receipt.baseRevision === request.expectedRevision &&
    isOpaqueString(response.receipt.resultingRevision, 256) &&
    response.receipt.resultingRevision !== request.expectedRevision
  ) {
    return {
      kind: 'saved',
      receipt: {
        projectId: request.projectId,
        baseRevision: request.expectedRevision,
        resultingRevision: response.receipt.resultingRevision,
      },
    };
  }
  return { kind: 'pending', reason: 'invalid-response' };
}

function isStoredRequest(value: string, projectId: string): boolean {
  try {
    if (new TextEncoder().encode(value).byteLength > MAX_PROJECT_HEAD_JSON_BYTES) return false;
    const request = JSON.parse(value) as unknown;
    return (
      isRecord(request) &&
      request.version === 1 &&
      request.projectId === projectId &&
      isOpaqueString(request.requestKey, 256) &&
      isRevision(request.expectedRevision) &&
      isOpaqueString(request.policyDigest, 256) &&
      isOpaqueString(request.operationDigest, 256) &&
      isProjectHeadBundle(request.bundle)
    );
  } catch {
    return false;
  }
}

export function parseStoredProjectHeadWriteRequest(
  value: string,
  projectId: string,
): ProjectHeadWriteRequest | undefined {
  if (!isProjectHeadProjectId(projectId) || !isStoredRequest(value, projectId)) return undefined;
  return JSON.parse(value) as ProjectHeadWriteRequest;
}

export function isProjectHeadBundle(value: unknown): value is ProjectDocumentBundle {
  try {
    if (!isRecord(value)) return false;
    const timeline = value.timeline;
    const visual = value.visual;
    const looks = value.lookInstances;
    if (
      !isRecord(timeline) ||
      timeline.schemaVersion !== 0 ||
      typeof timeline.id !== 'string' ||
      typeof timeline.rootCompositionId !== 'string' ||
      !isRecord(timeline.compositions) ||
      !Object.hasOwn(timeline.compositions, timeline.rootCompositionId) ||
      !Object.values(timeline.compositions).every(
        (composition) => isRecord(composition) && Array.isArray(composition.tracks),
      ) ||
      !isRecord(visual) ||
      !isRecord(looks) ||
      (value.graph !== undefined && !isRecord(value.graph)) ||
      (value.artifacts !== undefined && !isRecord(value.artifacts))
    )
      return false;
    if (
      validateSpikeProject(timeline as never).length > 0 ||
      validateJoyProjectV1(visual).length > 0 ||
      validateLookInstancesDocument(looks).length > 0 ||
      validateAuthoredSpeedSources(timeline as never, visual as never).length > 0
    )
      return false;
    if (value.graph !== undefined && validateWorkflowGraph(value.graph, 'graph').length > 0)
      return false;
    if (value.artifacts !== undefined && !isValidArtifactStore(value.artifacts)) return false;
    return true;
  } catch {
    return false;
  }
}

function isValidArtifactStore(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.artifacts) || !isRecord(value.versions)) return false;
  for (const [id, artifact] of Object.entries(value.artifacts)) {
    if (
      !isRecord(artifact) ||
      artifact.id !== id ||
      validateCreativeArtifact(artifact, `artifacts.${id}`).length > 0
    )
      return false;
  }
  for (const [artifactId, versions] of Object.entries(value.versions)) {
    if (!Array.isArray(versions)) return false;
    for (const version of versions) {
      if (
        !isRecord(version) ||
        version.artifactId !== artifactId ||
        typeof version.id !== 'string' ||
        version.id.length === 0 ||
        !Number.isInteger(version.revision) ||
        (version.revision as number) < 0 ||
        typeof version.createdAt !== 'string' ||
        validateArtifactContentRef(version.contentRef, `versions.${artifactId}.contentRef`).length >
          0 ||
        validateArtifactProvenance(version.provenance, `versions.${artifactId}.provenance`).length >
          0
      )
        return false;
    }
  }
  return true;
}

export function isProjectHeadProjectId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value);
}

function isOpaqueString(value: unknown, maxLength: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

function isRevision(value: unknown): value is string | null {
  return value === null || isOpaqueString(value, 256);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

async function settleRequestAndTransaction<T>(
  request: Promise<T>,
  transaction: Promise<void>,
): Promise<T> {
  const [requestOutcome, transactionOutcome] = await Promise.allSettled([request, transaction]);
  if (requestOutcome.status === 'rejected') throw requestOutcome.reason;
  if (transactionOutcome.status === 'rejected') throw transactionOutcome.reason;
  return requestOutcome.value;
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction failed'));
  });
}

function isConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'ConstraintError'
  );
}
