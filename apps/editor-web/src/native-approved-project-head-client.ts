import {
  IndexedDbPendingProjectHeadStore,
  parseStoredProjectHeadWriteRequest,
  validateProjectHeadWriteResponse,
  type PendingProjectHeadStore,
  type ProjectHeadIpcBridge,
  type ProjectHeadReceipt,
  type ProjectHeadSaveResult,
  type ProjectHeadWriteRequest,
} from './project-head-client.js';

export const APPROVED_PROJECT_HEAD_PENDING_DATABASE = 'joy-media-approved-project-head-pending-v1';
const STOP_RECEIPT_WAIT_MS = 5_000;

interface NativeApprovedProjectHeadTransport {
  commit(request: ProjectHeadWriteRequest): Promise<unknown>;
  receipt(request: ProjectHeadWriteRequest): Promise<unknown>;
  retire?(request: ProjectHeadWriteRequest): Promise<unknown>;
}

export type NativeApprovedProjectHeadReconciliation =
  | { readonly kind: 'none' | 'needs-approval' | 'retired' | 'unresolved' | 'request-conflict' }
  | { readonly kind: 'committed'; readonly receipt: ProjectHeadReceipt };

type PendingRead = NativeApprovedProjectHeadReconciliation & {
  readonly bytes?: string;
  readonly request?: ProjectHeadWriteRequest;
};

/** Frozen approved requests have a separate queue and a read-only startup recovery path. */
export class NativeApprovedProjectHeadClient {
  readonly #submitting = new Set<string>();

  constructor(
    private readonly store: PendingProjectHeadStore,
    private readonly transport: NativeApprovedProjectHeadTransport,
  ) {}

  async reconcile(
    projectId: string,
    isCurrent: () => boolean,
  ): Promise<NativeApprovedProjectHeadReconciliation> {
    if (this.#submitting.has(projectId)) return { kind: 'unresolved' };
    const result = await this.#readPending(projectId, isCurrent);
    return result.kind === 'committed'
      ? { kind: 'committed', receipt: result.receipt }
      : { kind: result.kind };
  }

  /** Only a live, explicitly approved request may reach the mutating channel. */
  async submit(
    input: ProjectHeadWriteRequest,
    isCurrent: () => boolean,
    stop?: AbortSignal,
  ): Promise<ProjectHeadSaveResult> {
    let request: ProjectHeadWriteRequest | undefined;
    let bytes: string;
    try {
      const {
        version,
        projectId,
        requestKey,
        expectedRevision,
        policyDigest,
        operationDigest,
        bundle,
      } = input;
      bytes = JSON.stringify({
        version,
        projectId,
        requestKey,
        expectedRevision,
        policyDigest,
        operationDigest,
        bundle,
      });
      request = parseStoredProjectHeadWriteRequest(bytes, projectId);
    } catch {
      return { kind: 'local-error' };
    }
    if (request === undefined || request.expectedRevision === null) return { kind: 'local-error' };
    const projectId = request.projectId;
    if (stop?.aborted || !canContinue(isCurrent)) return { kind: 'cancelled' };
    if (this.#submitting.has(projectId)) return { kind: 'pending', reason: 'unresolved-request' };
    this.#submitting.add(projectId);
    try {
      const previous = await this.#readPending(
        projectId,
        () => stop?.aborted === true || canContinue(isCurrent),
      );
      if (stop?.aborted) {
        if (previous.bytes !== bytes) return { kind: 'cancelled' };
        if (previous.kind === 'committed') return { kind: 'saved', receipt: previous.receipt };
        return await this.#retire(request);
      }
      if (!canContinue(isCurrent)) return { kind: 'cancelled' };
      if (previous.kind === 'unresolved') return { kind: 'pending', reason: 'unresolved-request' };
      if (
        previous.kind === 'request-conflict' ||
        (previous.request?.requestKey === request.requestKey && previous.bytes !== bytes)
      ) {
        return { kind: 'request-conflict' };
      }
      if (previous.kind === 'committed' && previous.bytes === bytes) {
        return { kind: 'saved', receipt: previous.receipt };
      }
      if (previous.kind === 'retired' && previous.bytes === bytes) return { kind: 'cancelled' };
      if (previous.kind === 'needs-approval') {
        // An absent receipt cannot rule out an earlier commit still in flight.
        if (previous.bytes === bytes) return await this.#dispatch(request, isCurrent, stop);
        if (previous.request === undefined || this.transport.retire === undefined) {
          return { kind: 'pending', reason: 'unresolved-request' };
        }
        if (!canContinue(isCurrent)) return { kind: 'cancelled' };
        const terminal = await this.transport.retire(previous.request);
        if (!canContinue(isCurrent)) return { kind: 'cancelled' };
        if (!isRetired(terminal)) {
          const oldResult = validateProjectHeadWriteResponse(terminal, previous.request);
          if (
            oldResult.kind === 'saved' &&
            oldResult.receipt.resultingRevision !== request.expectedRevision
          ) {
            return { kind: 'stale', currentRevision: oldResult.receipt.resultingRevision };
          }
          if (oldResult.kind !== 'saved') {
            return { kind: 'pending', reason: 'unresolved-request' };
          }
        }
      }
      if (previous.bytes !== undefined && !(await this.store.remove(projectId, previous.bytes))) {
        return { kind: 'pending', reason: 'unresolved-request' };
      }
      if (!canContinue(isCurrent)) return { kind: 'cancelled' };
      if (!(await this.store.stage(projectId, bytes))) {
        return { kind: 'pending', reason: 'unresolved-request' };
      }
      return await this.#dispatch(request, isCurrent, stop);
    } catch {
      return { kind: 'pending', reason: 'local-error' };
    } finally {
      this.#submitting.delete(projectId);
    }
  }

  async #dispatch(
    request: ProjectHeadWriteRequest,
    isCurrent: () => boolean,
    stop?: AbortSignal,
  ): Promise<ProjectHeadSaveResult> {
    if (stop?.aborted) return this.#retire(request);
    if (!canContinue(isCurrent)) return { kind: 'cancelled' };
    if (stop === undefined) return this.#commit(request);

    let retirement: Promise<ProjectHeadSaveResult> | undefined;
    let resolveStop!: (result: ProjectHeadSaveResult) => void;
    const stopped = new Promise<ProjectHeadSaveResult>((resolve) => {
      resolveStop = resolve;
    });
    const onStop = () => {
      retirement ??= this.#retire(request);
      void retirement.then(resolveStop);
    };
    stop.addEventListener('abort', onStop, { once: true });
    try {
      // The exact same immutable intent reaches the commit and retirement ports.
      // SQLite determines which wins. A transport conflict alone cannot prove Stop won.
      const commit = this.#commit(request);
      const first = await Promise.race([commit, stopped]);
      if (retirement === undefined || first.kind === 'saved') return first;
      // A transport failure leaves the frozen intent for receipt recovery.
      // Waiting for a separate, possibly lost commit acknowledgement cannot
      // prove cancellation and would keep the local Stop outcome open.
      return await retirement;
    } finally {
      stop.removeEventListener('abort', onStop);
    }
  }

  async #commit(request: ProjectHeadWriteRequest): Promise<ProjectHeadSaveResult> {
    try {
      const response = await this.transport.commit(request);
      return validateProjectHeadWriteResponse(response, request);
    } catch {
      return { kind: 'pending', reason: 'transport' };
    }
  }

  async #retire(request: ProjectHeadWriteRequest): Promise<ProjectHeadSaveResult> {
    if (this.transport.retire === undefined)
      return { kind: 'pending', reason: 'unresolved-request' };
    let clearDeadline: (() => void) | undefined;
    try {
      const deadline = new Promise<undefined>((resolve) => {
        const timer = setTimeout(resolve, STOP_RECEIPT_WAIT_MS);
        clearDeadline = () => clearTimeout(timer);
      });
      const response = await Promise.race([this.transport.retire(request), deadline]);
      if (isRetired(response)) return { kind: 'cancelled' };
      const saved = validateProjectHeadWriteResponse(response, request);
      return saved.kind === 'saved' ? saved : { kind: 'pending', reason: 'unresolved-request' };
    } catch {
      return { kind: 'pending', reason: 'transport' };
    } finally {
      clearDeadline?.();
    }
  }

  async #readPending(projectId: string, isCurrent: () => boolean): Promise<PendingRead> {
    try {
      if (!canContinue(isCurrent)) return { kind: 'unresolved' };
      const bytes = await this.store.read(projectId);
      if (bytes === undefined) return { kind: 'none' };
      const request = parseStoredProjectHeadWriteRequest(bytes, projectId);
      if (request === undefined || request.expectedRevision === null || !canContinue(isCurrent)) {
        return { kind: 'unresolved' };
      }
      const reply: unknown = await this.transport.receipt(request);
      if (!canContinue(isCurrent) || typeof reply !== 'object' || reply === null) {
        return { kind: 'unresolved' };
      }
      const data = reply as Record<string, unknown>;
      if (data.version !== 1) return { kind: 'unresolved' };
      if (data.kind === 'retired') return { kind: 'retired', bytes, request };
      if (data.kind === 'missing') return { kind: 'needs-approval', bytes, request };
      if (data.kind === 'request-conflict') return { kind: 'request-conflict' };
      if (data.kind === 'found') {
        const found = validateProjectHeadWriteResponse(
          { version: 1, kind: 'saved', receipt: data.receipt },
          request,
        );
        if (found.kind === 'saved')
          return { kind: 'committed', receipt: found.receipt, bytes, request };
      }
      return { kind: 'unresolved' };
    } catch {
      return { kind: 'unresolved' };
    }
  }
}

function canContinue(isCurrent: () => boolean): boolean {
  try {
    return isCurrent();
  } catch {
    return false;
  }
}

function isRetired(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    'version' in value &&
    value.version === 1 &&
    'kind' in value &&
    value.kind === 'retired'
  );
}

export function createDesktopNativeApprovedProjectHeadClient(
  bridge: ProjectHeadIpcBridge,
): NativeApprovedProjectHeadClient {
  return new NativeApprovedProjectHeadClient(
    new IndexedDbPendingProjectHeadStore(APPROVED_PROJECT_HEAD_PENDING_DATABASE),
    {
      commit: (request) => bridge.invoke('desktop.media.project.head.commit-approved', request),
      receipt: (request) => bridge.invoke('desktop.media.project.head.receipt', request),
      retire: (request) => bridge.invoke('desktop.media.project.head.retire-approved', request),
    },
  );
}
