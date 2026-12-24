import { claimApprovedHeadAdmission } from './approved-head-admission.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { FolderDuplicateRequest } from '@joy-media/project-persistence';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { localMediaResponse } from '../main/local-media-response.js';
import {
  resolvePackagedPairedTitleCli,
  runPairedTitleAction,
  type PairedTitleActionRequest,
  type PairedTrackColorActionRequest,
} from '../main/paired-title-action.js';
import {
  FOLDER_PREVIEW_TOKEN,
  FOLDER_PREVIEW_MAX_STREAMS,
  type FolderPreviewIdentity,
} from './project-folder-preview-snapshots.js';
import { MAX_FOLDER_PREVIEW_BYTES } from './project-folder-preview.js';
import type { FolderPreviewRequest, FolderReplacementRequest } from './project-folder-preview.js';
import { createSavedFolderOriginalControl } from './saved-folder-original-service.js';
import { ProresPreviewController } from './prores-preview.js';
import type { SavedOriginalRequest } from './saved-folder-original.js';
import {
  RECOVERY_TOKEN,
  type FolderRecoveryBegin,
  type FolderRecoveryRequest,
} from './project-folder-recovery.js';
import { MAX_FOLDER_ORIGINAL_BYTES } from '@joy-media/project-persistence/desktop';
import { Worker } from 'node:worker_threads';
import {
  StaleProjectHeadError,
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  ProjectHeadTrashedError,
  ProjectHeadPublicationInProgressError,
  ProjectLifecycleConflictError,
  InvalidProjectHeadInputError,
  ProjectFolderLegacyAdmissionError,
  isPairedEditHandoff,
  PAIRED_EDIT_OFFER_LIFETIME_MS,
  validatePreparedTrackColorPlan,
  type ProjectHeadReceipt,
} from '@joy-media/project-persistence/desktop';
import type {
  AsyncProjectHeadPort,
  AsyncProjectDocumentPort,
  ProjectHeadPort,
  ProjectDocumentPort,
} from '../main/media-channel.js';
import {
  isProjectFolderWorkerRequest,
  ProjectFolderServiceError,
  type ProjectFolderOperation,
  type ProjectFolderWorkerRequest,
  type ProjectFolderWorkerResponse,
} from './project-folder-worker-protocol.js';
export {
  createSavedVersion,
  inspectProjectMissingMedia,
  listSavedVersions,
  listTrashedProjectFolders,
  permanentlyDeleteTrashedProjectFolder,
  rebuildProjectLibraryIndex,
  relinkMissingMediaByFingerprint,
  restoreSavedVersion,
  restoreTrashedProjectFolder,
  scanCandidateMediaByFingerprint,
  setProjectFolderCoverReference,
  softTrashProjectFolder,
  type ExpiredSavedVersionRecord,
  type LifecycleErrorCode,
  type LifecycleResult,
  type MissingProjectMediaItem,
  type RelinkCandidateDecision,
  type SavedVersionRecord,
  type TrashReceipt,
  type TrashResourceEntry,
} from './project-folder-lifecycle.js';

/** A failed worker can have completed a write. Callers must reconcile before retrying. */
export class ProjectFolderWorkerOutcomeUnknownError extends Error {
  constructor(
    readonly failures?: ReadonlyArray<{
      readonly projectId?: string;
      readonly phase: 'head' | 'folder' | 'catalog';
    }>,
  ) {
    super('Project folder operation outcome is unknown');
    this.name = 'ProjectFolderWorkerOutcomeUnknownError';
  }
}

interface Pending {
  readonly operation: ProjectFolderOperation;
  readonly resolve: (value: ProjectFolderWorkerResponse) => void;
  readonly reject: (error: Error) => void;
}

// Keep this limit aligned with the private pending-command catalog.
const MAX_STAGED_COMMAND_BYTES = 256 * 1024;
// A second client on the same channel could mistake a late reply for a retry.
const OWNED_PROJECT_FOLDER_WORKERS = new WeakSet<Worker>();

type PreparedColorOutcome = {
  readonly kind: 'applied' | 'already-applied';
  readonly projectId: string;
  readonly currentRevision: string;
  readonly receipt: ProjectHeadReceipt;
};
export type PreparedColorReceiptLookup =
  | {
      readonly kind: 'receipt-found';
      readonly projectId: string;
      readonly currentRevision: string;
      readonly receipt: ProjectHeadReceipt;
      readonly attribution: 'this-attempt' | 'unattributed';
    }
  | {
      readonly kind: 'receipt-missing';
      readonly projectId: string;
      readonly currentRevision: string;
    };
export type PreparedColorInspection =
  | (PreparedColorOutcome & { readonly kind: 'already-applied' })
  | {
      readonly kind: 'ready';
      readonly projectId: string;
      readonly baseRevision: string;
      readonly apply: () => Promise<PreparedColorOutcome>;
      readonly cancel: () => Promise<void>;
      readonly reconcile: () => Promise<PreparedColorReceiptLookup>;
      readonly forgetReceipt: () => Promise<void>;
    };

const preparedColorRevision = (item: unknown): item is string =>
  typeof item === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(item);

function preparedColorOutcome(
  value: unknown,
  projectId: string,
  baseRevision: string,
): PreparedColorOutcome | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== 4
  )
    return;
  const result = value as Record<string, unknown>;
  const receipt = result.receipt;
  if (
    (result.kind !== 'applied' && result.kind !== 'already-applied') ||
    result.projectId !== projectId ||
    !preparedColorRevision(result.currentRevision) ||
    typeof receipt !== 'object' ||
    receipt === null ||
    Array.isArray(receipt) ||
    Object.keys(receipt).length !== 3
  )
    return;
  const data = receipt as Record<string, unknown>;
  if (
    data.projectId !== projectId ||
    data.baseRevision !== baseRevision ||
    !preparedColorRevision(data.resultingRevision) ||
    data.resultingRevision === baseRevision ||
    (result.kind === 'applied' && result.currentRevision !== data.resultingRevision)
  )
    return;
  return {
    kind: result.kind,
    projectId,
    currentRevision: result.currentRevision,
    receipt: { projectId, baseRevision, resultingRevision: data.resultingRevision },
  };
}

function preparedColorFailure(
  response: Extract<ProjectFolderWorkerResponse, { ok: false }>,
): never {
  if (response.code === 'stale') throw new StaleProjectHeadError(response.currentRevision ?? null);
  if (response.code === 'outcome-unknown') throw new ProjectFolderWorkerOutcomeUnknownError();
  throw new ProjectFolderServiceError(response.code);
}

/** Owns request correlation and orderly drain; payload validation belongs to the worker. */
export class ProjectFolderWorkerClient {
  private readonly pending = new Map<string, Pending>();
  // Generated IDs use a per-worker namespace and counter, so their history can
  // be checked without retaining every ordinary preview/read ID for the session.
  private readonly generatedRequestPrefix = `worker-${randomUUID()}-`;
  private generatedRequestCount = 0;
  private readonly stagedRequestIds = new Set<string>();
  private closing = false;
  private failed = false;
  private drainWaiters: Array<() => void> = [];
  private shutdownPromise: Promise<void> | undefined;
  private readonly pairedTitleLifetime = new AbortController();

  constructor(
    private readonly worker: Worker,
    private readonly shutdownTimeoutMs = 10_000,
    private readonly disposePreviewScratch?: () => Promise<void>,
  ) {
    if (OWNED_PROJECT_FOLDER_WORKERS.has(worker))
      throw new Error('Project folder worker already owned');
    OWNED_PROJECT_FOLDER_WORKERS.add(worker);
    worker.on('message', (message: unknown) => this.receive(message));
    worker.on('error', () => this.fail());
    worker.on('exit', () => this.fail());
  }

  request(
    projectId: string,
    operation: ProjectFolderOperation,
    payload: unknown,
  ): Promise<ProjectFolderWorkerResponse> {
    if (this.closing || this.failed || operation === 'shutdown')
      return Promise.reject(new ProjectFolderWorkerOutcomeUnknownError());
    return this.send(projectId, operation, payload);
  }

  /** Trusted main-process transport only. The caller must select and authorize
   * a staged catalog record and confirm its reply; this does neither. A transport
   * ID may be sent only once per worker, even when delivery is uncertain. Before
   * an explicit retry on a new channel, confirm the old worker has terminated. */
  requestStagedCommand(serializedRequest: string): Promise<ProjectFolderWorkerResponse> {
    if (this.closing || this.failed)
      return Promise.reject(new ProjectFolderWorkerOutcomeUnknownError());
    let request: ProjectFolderWorkerRequest;
    try {
      if (
        typeof serializedRequest !== 'string' ||
        Buffer.byteLength(serializedRequest, 'utf8') > MAX_STAGED_COMMAND_BYTES
      )
        throw new Error();
      const parsed: unknown = JSON.parse(serializedRequest);
      if (
        JSON.stringify(parsed) !== serializedRequest ||
        !isProjectFolderWorkerRequest(parsed) ||
        (parsed.operation !== 'command.apply' &&
          parsed.operation !== 'command.undo' &&
          parsed.operation !== 'command.redo') ||
        typeof parsed.payload !== 'object' ||
        parsed.payload === null ||
        Array.isArray(parsed.payload) ||
        (parsed.payload as Record<string, unknown>).projectId !== parsed.projectId
      )
        throw new Error();
      request = parsed;
    } catch {
      return Promise.reject(new Error('Invalid project folder request'));
    }
    if (
      this.stagedRequestIds.has(request.requestId) ||
      this.wasGeneratedRequestId(request.requestId)
    )
      return Promise.reject(new Error('Project folder transport ID already used'));
    this.stagedRequestIds.add(request.requestId);
    return this.sendEnvelope(request);
  }

  /** Explicit action for the Electron main process on an already open project. */
  async runPairedTitle(
    projectId: string,
    expectedRevision: string,
    request: PairedTitleActionRequest,
    signal?: AbortSignal,
  ): Promise<object> {
    const lifetime = this.pairedTitleLifetime.signal;
    return runPairedTitleAction(
      this,
      resolvePackagedPairedTitleCli(process.resourcesPath),
      projectId,
      expectedRevision,
      request,
      signal === undefined ? lifetime : AbortSignal.any([lifetime, signal]),
    );
  }

  async runPairedTrackColor(
    projectId: string,
    expectedRevision: string,
    request: PairedTrackColorActionRequest,
    signal?: AbortSignal,
  ): Promise<object> {
    const lifetime = this.pairedTitleLifetime.signal;
    return runPairedTitleAction(
      this,
      resolvePackagedPairedTitleCli(process.resourcesPath),
      projectId,
      expectedRevision,
      request,
      signal === undefined ? lifetime : AbortSignal.any([lifetime, signal]),
    );
  }

  /** Trusted main only: inspection is not native approval or mounted-editor admission. */
  async inspectPreparedTrackColor(
    projectId: string,
    value: unknown,
    signal?: AbortSignal,
  ): Promise<PreparedColorInspection> {
    const plan = validatePreparedTrackColorPlan(value, projectId);
    if (plan === undefined) throw new InvalidProjectHeadInputError('Invalid prepared color plan');
    const active =
      signal === undefined
        ? this.pairedTitleLifetime.signal
        : AbortSignal.any([this.pairedTitleLifetime.signal, signal]);
    const unavailable = () => new ProjectFolderServiceError('paired-edit-unavailable');
    if (active.aborted) throw unavailable();
    const attemptId = randomUUID();
    let finished = false;
    let submitted = false;
    let cancelled = false;
    let cancellation: Promise<void> | undefined;
    const cancel = () => {
      cancelled = true;
      if (finished) return cancellation ?? Promise.resolve();
      cancellation ??= this.request(projectId, 'prepared-color.cancel', { attemptId }).then(
        (reply) => {
          if (!reply.ok) throw unavailable();
        },
      );
      if (!submitted) {
        finished = true;
        active.removeEventListener('abort', abort);
        clearTimeout(timer);
      }
      return cancellation;
    };
    const abort = () => {
      void cancel().catch(() => undefined);
    };
    const forgetReceipt = async () => {
      const reply = await this.request(projectId, 'prepared-color.forget', { attemptId });
      if (!reply.ok) preparedColorFailure(reply);
    };
    const reconcile = async (): Promise<PreparedColorReceiptLookup> => {
      if (!submitted) throw unavailable();
      const reply = await this.request(projectId, 'prepared-color.receipt', { attemptId });
      if (!reply.ok) preparedColorFailure(reply);
      const value = reply.value;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw unavailable();
      const result = value as Record<string, unknown>;
      if (result.projectId !== projectId || !preparedColorRevision(result.currentRevision))
        throw unavailable();
      if (result.kind === 'receipt-missing' && Object.keys(result).length === 3)
        return { kind: 'receipt-missing', projectId, currentRevision: result.currentRevision };
      if (
        result.kind === 'receipt-found' &&
        Object.keys(result).length === 5 &&
        (result.attribution === 'this-attempt' || result.attribution === 'unattributed')
      ) {
        const { attribution, ...outcome } = result;
        const found = preparedColorOutcome(
          { ...outcome, kind: 'already-applied' },
          projectId,
          plan.baseRevision,
        );
        if (found !== undefined) return { ...found, kind: 'receipt-found', attribution };
      }
      throw unavailable();
    };
    const timer = setTimeout(abort, PAIRED_EDIT_OFFER_LIFETIME_MS);
    timer.unref();
    active.addEventListener('abort', abort, { once: true });
    let handedOff = false;
    try {
      const reply = await this.request(projectId, 'prepared-color.inspect', { attemptId, plan });
      if (active.aborted || cancelled) throw unavailable();
      if (!reply.ok) preparedColorFailure(reply);
      const result = reply.value;
      const historical = preparedColorOutcome(result, projectId, plan.baseRevision);
      if (historical?.kind === 'already-applied') {
        finished = true;
        return { ...historical, kind: 'already-applied' };
      }
      if (
        typeof result !== 'object' ||
        result === null ||
        Array.isArray(result) ||
        Object.keys(result).length !== 4 ||
        (result as Record<string, unknown>).kind !== 'ready' ||
        (result as Record<string, unknown>).projectId !== projectId ||
        (result as Record<string, unknown>).baseRevision !== plan.baseRevision ||
        (result as Record<string, unknown>).attemptId !== attemptId
      )
        throw unavailable();
      handedOff = true;
      return {
        kind: 'ready',
        projectId,
        baseRevision: plan.baseRevision,
        cancel,
        reconcile,
        forgetReceipt,
        apply: async () => {
          if (finished || submitted || cancelled || active.aborted) throw unavailable();
          submitted = true;
          let settled = false;
          try {
            const applied = await this.request(projectId, 'prepared-color.apply', { attemptId });
            if (cancelled || active.aborted) throw new ProjectFolderWorkerOutcomeUnknownError();
            if (!applied.ok) {
              settled = applied.code !== 'outcome-unknown';
              preparedColorFailure(applied);
            }
            const outcome = preparedColorOutcome(applied.value, projectId, plan.baseRevision);
            if (outcome === undefined) throw new ProjectFolderWorkerOutcomeUnknownError();
            settled = true;
            return outcome;
          } catch (error) {
            if (cancelled || active.aborted) throw new ProjectFolderWorkerOutcomeUnknownError();
            throw error;
          } finally {
            finished = true;
            active.removeEventListener('abort', abort);
            clearTimeout(timer);
            if (settled) void forgetReceipt().catch(() => undefined);
          }
        },
      };
    } finally {
      if (!handedOff) {
        if (!finished) await cancel().catch(() => undefined);
        else await cancellation?.catch(() => undefined);
        finished = true;
        active.removeEventListener('abort', abort);
        clearTimeout(timer);
      }
    }
  }

  /** Main-process grant issuance for an explicit action on the open project. Keep
   * the returned line inside the private delivery path to CLI stdin. */
  async offerPairedTitle(
    projectId: string,
    expectedRevision: string,
    signal?: AbortSignal,
    cleanup?: { readonly retainPlans: true },
    mode: 'prepared-title' | 'human-color' = 'prepared-title',
    approvedFrame?: string,
  ): Promise<{
    takeStdinLine: () => string;
    revoke: () => Promise<void>;
  }> {
    const unavailable = () => new ProjectFolderServiceError('paired-edit-unavailable');
    if (signal?.aborted) throw unavailable();
    const offerId = randomUUID();
    const deadline = performance.now() + PAIRED_EDIT_OFFER_LIFETIME_MS;
    let line: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revocation: Promise<void> | undefined;
    let interrupt: (() => void) | undefined;
    const forget = () => {
      line = undefined;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    };
    const revoke = () => {
      forget();
      revocation ??= this.request(projectId, 'paired-edit.revoke', { offerId, ...cleanup }).then(
        (reply) => {
          if (!reply.ok) throw unavailable();
        },
        () => {
          throw unavailable();
        },
      );
      return revocation;
    };
    const cancel = () => {
      interrupt?.();
      void revoke().catch(() => undefined);
    };
    const cancelled = new Promise<never>((_, reject) => {
      interrupt = () => reject(unavailable());
    });
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const pending = this.request(projectId, 'paired-edit.offer', {
        offerId,
        expectedRevision,
        mode,
        ...(mode === 'human-color' ? { approvedFrame } : {}),
      });
      const reply = await Promise.race([pending, cancelled]);
      interrupt = undefined;
      if (!reply.ok) {
        if (reply.code === 'stale') throw new StaleProjectHeadError(reply.currentRevision ?? null);
        throw unavailable();
      }
      const { kind, handoff } = (reply.value ?? {}) as { kind?: unknown; handoff?: unknown };
      const remaining = deadline - performance.now();
      if (
        this.closing ||
        this.failed ||
        signal?.aborted ||
        remaining <= 0 ||
        kind !== 'offer' ||
        !isPairedEditHandoff(handoff) ||
        handoff.projectId !== projectId ||
        handoff.sessionId !== offerId
      )
        throw unavailable();
      line = JSON.stringify(handoff) + '\n';
      timer = setTimeout(forget, remaining);
      timer.unref();
      return {
        takeStdinLine: () => {
          if (line === undefined || this.closing || this.failed || performance.now() >= deadline) {
            line = undefined;
            throw unavailable();
          }
          const result = line;
          line = undefined;
          return result;
        },
        revoke,
      };
    } catch (error) {
      interrupt = undefined;
      cancel();
      if (error instanceof StaleProjectHeadError && !signal?.aborted) throw error;
      throw unavailable();
    }
  }

  private send(
    projectId: string,
    operation: ProjectFolderOperation,
    payload: unknown,
  ): Promise<ProjectFolderWorkerResponse> {
    let requestId: string;
    do {
      if (this.generatedRequestCount >= Number.MAX_SAFE_INTEGER)
        return Promise.reject(new ProjectFolderWorkerOutcomeUnknownError());
      requestId = this.generatedRequestPrefix + ++this.generatedRequestCount;
    } while (this.stagedRequestIds.has(requestId));
    const request: ProjectFolderWorkerRequest = {
      version: 1,
      requestId,
      projectId,
      operation,
      payload,
    };
    return this.sendEnvelope(request);
  }

  private wasGeneratedRequestId(requestId: string): boolean {
    if (!requestId.startsWith(this.generatedRequestPrefix)) return false;
    const suffix = requestId.slice(this.generatedRequestPrefix.length);
    if (!/^[1-9]\d*$/u.test(suffix)) return false;
    const number = Number(suffix);
    return Number.isSafeInteger(number) && number <= this.generatedRequestCount;
  }

  private sendEnvelope(request: ProjectFolderWorkerRequest): Promise<ProjectFolderWorkerResponse> {
    if (!isProjectFolderWorkerRequest(request))
      return Promise.reject(new Error('Invalid project folder request'));
    if (this.pending.has(request.requestId))
      return Promise.reject(new Error('Project folder transport ID already used'));
    return new Promise((resolve, reject) => {
      this.pending.set(request.requestId, { operation: request.operation, resolve, reject });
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
    this.pairedTitleLifetime.abort();
    this.closing = true;
    // Trusted parent control message bypasses the per-project work queue.
    // It cancels only read-only preview preparation, not saved-head writes.
    if (
      [...this.pending.values()].some(
        (p) => p.operation === 'media.preview' || p.operation === 'media.export.original',
      )
    ) {
      try {
        this.worker.postMessage({ kind: 'cancel-preview-preparation' });
      } catch {
        /* ordinary drain/termination and scratch cleanup still run */
      }
    }
    this.shutdownPromise = (async () => {
      let primary: unknown;
      const bounded = async <T>(work: Promise<T>): Promise<T> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            work,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new ProjectFolderWorkerOutcomeUnknownError()),
                this.shutdownTimeoutMs,
              );
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };
      try {
        await bounded(
          (async () => {
            if (this.pending.size > 0)
              await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
            if (this.failed) throw new ProjectFolderWorkerOutcomeUnknownError();
            const result = await this.send('worker-control', 'shutdown', {});
            if (!result.ok) throw new ProjectFolderWorkerOutcomeUnknownError(result.failures);
            if (
              typeof result.value !== 'object' ||
              result.value === null ||
              (result.value as { kind?: unknown }).kind !== 'closed'
            )
              throw new ProjectFolderWorkerOutcomeUnknownError();
          })(),
        );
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
          primary =
            primary === undefined
              ? error
              : new AggregateError([primary, error], 'Folder worker shutdown failed');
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
    if (
      response.version !== 1 ||
      typeof requestId !== 'string' ||
      (response.ok !== true && response.ok !== false) ||
      (response.ok === false && typeof response.code !== 'string') ||
      (response.ok === false &&
        response.code === 'stale' &&
        response.currentRevision !== null &&
        typeof response.currentRevision !== 'string') ||
      (response.ok === true && !Object.hasOwn(response, 'value'))
    ) {
      this.fail();
      return;
    }
    if (
      response.ok === false &&
      response.code === 'shutdown-failed' &&
      (!Array.isArray(response.failures) ||
        response.failures.length > 4096 ||
        !response.failures.every((item: unknown) => {
          if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
          const failure = item as Record<string, unknown>;
          return (
            ['head', 'folder', 'catalog'].includes(String(failure.phase)) &&
            (failure.projectId === undefined ||
              (typeof failure.projectId === 'string' &&
                /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(failure.projectId)))
          );
        }))
    ) {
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
    this.pairedTitleLifetime.abort();
    for (const pending of this.pending.values())
      pending.reject(new ProjectFolderWorkerOutcomeUnknownError());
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
    const worker = new Worker(new URL('./project-folder-worker.js', import.meta.url), {
      workerData: { ...config, previewScratchRoot },
    });
    return new ProjectFolderWorkerClient(worker, 10_000, () =>
      rm(previewScratchRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
    );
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
  const worker = new Worker(new URL('./project-folder-worker.js', import.meta.url), {
    workerData: { ...config, packageOnly: true },
  });
  return new ProjectFolderWorkerClient(worker);
}

/** Route a catalog-bound project only to its worker; fallback is for an unbound legacy ID. */
export function createProjectFolderPorts(
  client: ProjectFolderWorkerClient,
  legacyHeads: ProjectHeadPort,
  legacyDocuments: ProjectDocumentPort,
): { readonly heads: AsyncProjectHeadPort; readonly documents: AsyncProjectDocumentPort } {
  const run = async <T>(
    projectId: string,
    operation: ProjectFolderOperation,
    payload: unknown,
    fallback: () => T,
  ): Promise<T> => {
    const response = await client.request(projectId, operation, payload);
    if (!response.ok) {
      switch (response.code) {
        case 'stale':
          throw new StaleProjectHeadError(response.currentRevision ?? null);
        case 'request-conflict':
          throw new ProjectHeadRequestConflictError();
        case 'request-retired':
          throw new ProjectHeadRequestRetiredError();
        case 'trashed':
          throw new ProjectHeadTrashedError();
        case 'publication-in-progress':
          throw new ProjectHeadPublicationInProgressError();
        case 'lifecycle-conflict':
          throw new ProjectLifecycleConflictError();
        case 'invalid-input':
          throw new InvalidProjectHeadInputError('Invalid project request');
        case 'busy':
        case 'changed':
        case 'missing':
        case 'wrong-project':
        case 'damaged':
        case 'unsafe-path':
        case 'read-only':
        case 'closed':
        case 'unsupported':
        case 'recovery':
        case 'io':
        case 'folder-purge-unsupported':
          throw new ProjectFolderServiceError(response.code);
        default:
          throw new Error('Project folder operation failed');
      }
    }
    const value = response.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      throw new Error('Invalid worker response');
    const result = value as { kind?: unknown; value?: unknown };
    if (result.kind === 'unbound') {
      try {
        return fallback();
      } catch (error) {
        if (error instanceof ProjectFolderLegacyAdmissionError)
          throw new ProjectFolderServiceError('recovery');
        throw error;
      }
    }
    if (result.kind !== 'bound') throw new Error('Invalid worker response');
    return result.value as T;
  };
  const heads: AsyncProjectHeadPort = {
    readHead: (projectId) => run(projectId, 'head.read', {}, () => legacyHeads.readHead(projectId)),
    inspectHead: (projectId) =>
      run(projectId, 'head.inspect', {}, () => legacyHeads.inspectHead(projectId)),
    commit: (request) =>
      run(request.projectId, 'head.commit', request, () => legacyHeads.commit(request)),
    purgeHead: (projectId, expectedRevision, expectedLifecycleGeneration) =>
      run(projectId, 'head.purge', { expectedRevision, expectedLifecycleGeneration }, () =>
        legacyHeads.purgeHead(projectId, expectedRevision, expectedLifecycleGeneration),
      ),
    ...(legacyHeads.commitWithUndo === undefined
      ? {}
      : {
          commitWithUndo: (request, approvalAdmission) =>
            run(
              request.projectId,
              'head.commit-with-undo',
              approvalAdmission === undefined ? request : { ...request, approvalAdmission },
              () => {
                if (approvalAdmission !== undefined) claimApprovedHeadAdmission(approvalAdmission);
                return legacyHeads.commitWithUndo!(request);
              },
            ),
        }),
    ...(legacyHeads.retireApproved === undefined
      ? {}
      : {
          retireApproved: (request) =>
            run(request.projectId, 'head.retire', request, () =>
              legacyHeads.retireApproved!(request),
            ),
        }),
    ...(legacyHeads.readReceiptForRequest === undefined
      ? {}
      : {
          readReceiptForRequest: (request) =>
            run(request.projectId, 'head.receipt', request, () =>
              legacyHeads.readReceiptForRequest!(request),
            ),
        }),
    ...(legacyHeads.projectLifecycle === undefined
      ? {}
      : {
          projectLifecycle: (projectId) =>
            run(projectId, 'lifecycle.read', {}, () => legacyHeads.projectLifecycle!(projectId)),
        }),
    ...(legacyHeads.transitionProjectLifecycle === undefined
      ? {}
      : {
          transitionProjectLifecycle: (request) =>
            run(request.projectId, 'lifecycle.transition', request, () =>
              legacyHeads.transitionProjectLifecycle!(request),
            ),
        }),
  };
  const documents: AsyncProjectDocumentPort = {
    get: (projectId, revisionId) =>
      run(projectId, 'document.read', { revisionId }, () =>
        legacyDocuments.get(projectId, revisionId),
      ),
    put: (write) => run(write.projectId, 'document.write', write, () => legacyDocuments.put(write)),
  };
  return { heads, documents };
}

/** Main-process create and close; caller supplies no filesystem paths. */
export function createProjectFolderControl(client: ProjectFolderWorkerClient) {
  const savedOriginals = createSavedFolderOriginalControl(client);
  const proresPreviews = new ProresPreviewController(savedOriginals);
  // URLs name logical capabilities for this renderer lifetime. At most eight
  // private worker snapshots are resident; an idle one can be discarded and
  // recreated on demand without invalidating its consumer's saved URL.
  type Stream = FolderPreviewIdentity & {
    projectId: string;
    assetId: string;
    controller: AbortController;
    readers: Set<Promise<void>>;
    workerToken?: string;
    touched: number;
    draft?: FolderPreviewRequest['draft'];
  };
  const streams = new Map<string, Stream>();
  type Recovery = {
    projectId: string;
    request: FolderRecoveryBegin;
    busy: boolean;
    revoked: boolean;
    finalizing: boolean;
  };
  const recoveries = new Map<string, Recovery>();
  type ProxyJob = {
    projectId: string;
    revision: string;
    revoked: boolean;
    cleanup?: Promise<boolean>;
  };
  const proxyJobs = new Map<string, ProxyJob>();

  const recoveryPublications = new Set<Promise<unknown>>();
  let recoveryClosing = false;
  const waitForRecoveryPublications = async (): Promise<void> => {
    recoveryClosing = true;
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
    } catch {
      return false;
    }
  };
  const disposeProxy = (jobId: string, job: ProxyJob): Promise<boolean> => {
    job.revoked = true;
    job.cleanup ??= client
      .request(job.projectId, 'media.proxy.dispose', { revision: job.revision, jobId })
      .then(
        (response) => {
          const released =
            response.ok && object(response.value) && response.value.kind === 'released';
          if (released && proxyJobs.get(jobId) === job) proxyJobs.delete(jobId);
          return released;
        },
        () => false,
      )
      .then((released) => {
        if (!released) delete job.cleanup;
        return released;
      });
    return job.cleanup;
  };
  const revokeProxies = (projectId?: string) => {
    for (const [id, job] of proxyJobs)
      if (projectId === undefined || job.projectId === projectId) void disposeProxy(id, job);
  };
  const abortRecovery = async (projectId: string, token: string): Promise<unknown> => {
    const recovery = recoveries.get(token);
    if (recovery === undefined) return { kind: 'discarded' };
    if (recovery.projectId !== projectId || recovery.finalizing) return { kind: 'unavailable' };
    recovery.revoked = true;
    try {
      const result = await client.request(projectId, 'media.recovery', { action: 'abort', token });
      if (result.ok && object(result.value) && result.value.kind === 'discarded') {
        recoveries.delete(token);
        return { kind: 'discarded' };
      }
    } catch {
      /* retain the unconfirmed cleanup for close/shutdown */
    }
    return { kind: 'unavailable', cleanupWarning: true };
  };
  const ensureRoom = async (): Promise<boolean> => {
    const residents = [...streams].filter(([, stream]) => stream.workerToken !== undefined);
    if (residents.length < FOLDER_PREVIEW_MAX_STREAMS) return true;
    // Prefer revoked readers whose earlier cleanup was unconfirmed; otherwise
    // evict the least recently used idle snapshot, not an active response.
    const idle = residents
      .filter(([, stream]) => stream.readers.size === 0)
      .sort(
        ([, a], [, b]) =>
          Number(b.controller.signal.aborted) - Number(a.controller.signal.aborted) ||
          a.touched - b.touched,
      );
    for (const [token, stream] of idle) {
      if (!(await releaseWorker(stream.projectId, stream.workerToken!))) continue;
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
  const verified = (
    value: unknown,
  ): value is Record<string, unknown> & FolderPreviewIdentity & { kind: 'stream'; token: string } =>
    object(value) &&
    value.kind === 'stream' &&
    typeof value.token === 'string' &&
    FOLDER_PREVIEW_TOKEN.test(value.token) &&
    typeof value.sha256 === 'string' &&
    /^[a-f0-9]{64}$/u.test(value.sha256) &&
    typeof value.bytes === 'number' &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes > MAX_FOLDER_PREVIEW_BYTES &&
    value.bytes <= MAX_FOLDER_ORIGINAL_BYTES &&
    typeof value.mimeType === 'string' &&
    /^[a-z]+\/[a-z0-9.+-]+$/iu.test(value.mimeType);
  const release = async (projectId: string, token: string): Promise<unknown> => {
    const stream = streams.get(token);
    if (stream === undefined) return { kind: 'released' };
    if (stream.projectId !== projectId) return { kind: 'pending' };
    // Synchronous abort prevents further reads even if preparation is queued.
    stream.controller.abort();
    return serialize(async () => {
      await drain(stream);
      if (stream.workerToken !== undefined && !(await releaseWorker(projectId, stream.workerToken)))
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
    async openProresPreview(projectId: string, request: SavedOriginalRequest, sha256: string) {
      const epoch = epochs.get(projectId) ?? 0,
        renderer = rendererEpoch;
      if (stopped || closingProjects.has(projectId)) return { kind: 'unavailable' } as const;
      const value = await proresPreviews.prepare(projectId, request, sha256);
      if (
        value.kind === 'ready' &&
        (stopped ||
          closingProjects.has(projectId) ||
          renderer !== rendererEpoch ||
          epoch !== (epochs.get(projectId) ?? 0))
      ) {
        await proresPreviews.release(projectId, value.token);
        return { kind: 'unavailable' } as const;
      }
      return value;
    },
    releaseProresPreview: (projectId: string, token: string) =>
      proresPreviews.release(projectId, token),
    serveProresPreview: (request: Request) => proresPreviews.serve(request),
    openSavedOriginal(projectId: string, request: SavedOriginalRequest): Promise<unknown> {
      return stopped || recoveryClosing || closingProjects.has(projectId)
        ? Promise.resolve({ kind: 'unavailable' })
        : savedOriginals.open(projectId, request);
    },
    openSavedOriginalForWaveform(
      projectId: string,
      request: SavedOriginalRequest,
    ): Promise<unknown> {
      return stopped || recoveryClosing || closingProjects.has(projectId)
        ? Promise.resolve({ kind: 'unavailable' })
        : savedOriginals.open(projectId, request, true);
    },
    /** Main-process only; staged bytes remain provisional until the caller verifies its held descriptor. */
    copySavedOriginalForSpeech(
      projectId: string,
      request: SavedOriginalRequest,
      signal: AbortSignal,
      write: (block: Uint8Array) => Promise<void>,
    ) {
      if (stopped || recoveryClosing || closingProjects.has(projectId))
        return Promise.reject(new Error('Saved speech source is unavailable'));
      return savedOriginals.copyForSpeech(projectId, request, signal, write);
    },
    releaseSavedOriginal: savedOriginals.release,
    checkSavedOriginalLive: savedOriginals.checkLive,
    serveSavedOriginal: savedOriginals.serve,
    async servePreview(request: Request): Promise<Response> {
      const unavailable = () => new Response(null, { status: 404 });
      try {
        const url = new URL(request.url);
        const match = /^\/_joy-folder-preview\/([a-f0-9]{48})$/u.exec(url.pathname);
        if (
          stopped ||
          url.protocol !== 'joy-media-app:' ||
          url.hostname !== 'renderer' ||
          url.username ||
          url.password ||
          url.port ||
          url.search ||
          url.hash ||
          !match
        )
          return unavailable();
        const token = match[1]!;
        const stream = streams.get(token);
        if (stream === undefined || stream.controller.signal.aborted) return unavailable();
        if (request.method !== 'GET' && request.method !== 'HEAD')
          return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
        return await serialize(async () => {
          const valid = () =>
            !stopped &&
            streams.get(token) === stream &&
            !stream.controller.signal.aborted &&
            !request.signal.aborted;
          if (!valid()) return unavailable();
          if (stream.workerToken === undefined) {
            if (!(await ensureRoom()) || !valid()) return unavailable();
            const value = unpack(
              await client.request(stream.projectId, 'media.preview', {
                assetId: stream.assetId,
                mode: 'stream',
                ...(stream.draft === undefined ? {} : { draft: stream.draft }),
              }),
            );
            if (!verified(value)) return unavailable();
            if (
              !valid() ||
              value.sha256 !== stream.sha256 ||
              value.bytes !== stream.bytes ||
              value.mimeType !== stream.mimeType
            ) {
              await releaseWorker(stream.projectId, value.token);
              return unavailable();
            }
            stream.workerToken = value.token;
          }
          const workerToken = stream.workerToken;
          const reply = await client.request(stream.projectId, 'media.preview.access', {
            token: workerToken,
          });
          const value = unpack(reply);
          if (
            !valid() ||
            !object(value) ||
            value.kind !== 'stream-access' ||
            value.token !== workerToken ||
            value.sha256 !== stream.sha256 ||
            value.bytes !== stream.bytes ||
            value.mimeType !== stream.mimeType ||
            typeof value.path !== 'string' ||
            !isAbsolute(value.path)
          )
            return unavailable();
          if (stream.readers.size >= 8) return new Response(null, { status: 429 });
          stream.touched = ++clock;
          return localMediaResponse(
            value.path,
            stream.mimeType,
            request.method,
            request.headers.get('range'),
            {
              expectedBytes: stream.bytes,
              signal: AbortSignal.any([stream.controller.signal, request.signal]),
              onReader: (closed) => {
                stream.readers.add(closed);
                void closed.then(() => stream.readers.delete(closed));
              },
            },
          );
        });
      } catch {
        return unavailable();
      }
    },
    releasePreview: release,
    /** Revoke the previous renderer lifetime, including replies not yet delivered. */
    async revokePreviewStreams(): Promise<void> {
      rendererEpoch++;
      savedOriginals.revoke();
      await proresPreviews.revoke();
      revokeProxies();
      const owned = [...streams];
      const transfers = [...recoveries];
      await Promise.all([
        ...owned.map(([token, stream]) => release(stream.projectId, token)),
        ...transfers
          .filter(([, recovery]) => !recovery.finalizing)
          .map(([token, recovery]) => abortRecovery(recovery.projectId, token)),
      ]);
    },
    async stopPreviewStreams(): Promise<void> {
      stopped = true;
      rendererEpoch++;
      savedOriginals.revoke();
      await proresPreviews.close();
      revokeProxies();
      await Promise.all([...streams.values()].map(drain));
      streams.clear();
    },
    async duplicate(request: FolderDuplicateRequest): Promise<unknown> {
      if (stopped || recoveryClosing || closingProjects.has(request.sourceProjectId))
        return undefined;
      const response = await client.request(request.sourceProjectId, 'duplicate', request);
      return response.ok ? response.value : undefined;
    },
    async registerSelected(folder: string): Promise<unknown> {
      const response = await client.request('worker-control', 'folder.register-selected', {
        folder,
      });
      return response.ok ? response.value : { kind: 'error', code: response.code };
    },
    async create(
      title: string,
      request: Parameters<ProjectHeadPort['commit']>[0],
      location?: { readonly root: string; readonly parentIdentity: string } | Record<string, never>,
    ): Promise<unknown> {
      const response = await client.request(request.projectId, 'create', {
        title,
        commit: request,
        ...(location === undefined ? {} : { location }),
      });
      if (!response.ok) return { kind: 'error', code: response.code };
      return response.value;
    },
    async proxy(
      projectId: string,
      request: {
        action: 'start' | 'status' | 'cancel' | 'release';
        revision: string;
        assetId?: string;
        maxHeight?: number;
        jobId?: string;
      },
    ): Promise<unknown> {
      const epoch = epochs.get(projectId) ?? 0,
        renderer = rendererEpoch;
      const valid = () =>
        !stopped &&
        !closingProjects.has(projectId) &&
        renderer === rendererEpoch &&
        epoch === (epochs.get(projectId) ?? 0);
      if (!valid()) return { kind: 'unavailable' };
      try {
        if (request.action === 'start') {
          const value = unpack(
            await client.request(projectId, 'media.proxy.start', {
              assetId: request.assetId,
              revision: request.revision,
              maxHeight: request.maxHeight,
            }),
          );
          if (
            !object(value) ||
            value.kind !== 'started' ||
            typeof value.jobId !== 'string' ||
            !/^[a-f0-9]{32}$/u.test(value.jobId)
          )
            return valid() &&
              object(value) &&
              (value.kind === 'busy' || value.kind === 'full' || value.kind === 'closed')
              ? { kind: value.kind }
              : { kind: 'unavailable' };
          const job: ProxyJob = { projectId, revision: request.revision, revoked: false };
          if (proxyJobs.has(value.jobId)) return { kind: 'unavailable' };
          proxyJobs.set(value.jobId, job);
          if (!valid()) {
            void disposeProxy(value.jobId, job);
            return { kind: 'unavailable' };
          }
          return { kind: 'started', jobId: value.jobId };
        }
        const id = request.jobId!;
        const job = proxyJobs.get(id);
        if (!job || job.projectId !== projectId || job.revision !== request.revision)
          return { kind: 'unavailable' };
        if (request.action === 'cancel' || request.action === 'release') {
          if (request.action === 'cancel') {
            void disposeProxy(id, job);
            return { kind: 'cancelled' };
          }
          if (job.revoked)
            return (await disposeProxy(id, job)) ? { kind: 'released' } : { kind: 'unavailable' };
          const response = await client.request(projectId, 'media.proxy.release', {
            revision: job.revision,
            jobId: id,
          });
          if (!valid() || job.revoked) return { kind: 'unavailable' };
          if (response.ok && object(response.value) && response.value.kind === 'released') {
            proxyJobs.delete(id);
            return { kind: 'released' };
          }
          return response.ok && object(response.value) && response.value.kind === 'running'
            ? { kind: 'running' }
            : { kind: 'unavailable' };
        }
        if (job.revoked) return { kind: 'unavailable' };
        const value = unpack(
          await client.request(projectId, 'media.proxy.status', {
            revision: job.revision,
            jobId: id,
          }),
        );
        if (!valid() || job.revoked || proxyJobs.get(id) !== job || !object(value))
          return { kind: 'unavailable' };
        if (
          value.kind === 'ready' &&
          value.data instanceof Uint8Array &&
          value.data.byteLength > 0 &&
          value.data.byteLength <= 8 * 1024 * 1024 &&
          typeof value.sourceSha256 === 'string' &&
          /^[a-f0-9]{64}$/u.test(value.sourceSha256) &&
          value.mimeType === 'video/mp4'
        )
          return {
            kind: 'ready',
            data: value.data,
            sourceSha256: value.sourceSha256,
            mimeType: value.mimeType,
          };
        if (value.kind === 'running' || value.kind === 'failed' || value.kind === 'cancelled')
          return { kind: value.kind };
        return { kind: 'unavailable' };
      } catch {
        return { kind: 'unavailable' };
      }
    },
    async readFont(projectId: string, fontId: string): Promise<unknown> {
      if (stopped || closingProjects.has(projectId)) return { kind: 'unavailable' };
      const epoch = epochs.get(projectId) ?? 0;
      const renderer = rendererEpoch;
      const result = unpack(await client.request(projectId, 'font.read', { fontId }));
      return !stopped &&
        !closingProjects.has(projectId) &&
        renderer === rendererEpoch &&
        (epochs.get(projectId) ?? 0) === epoch
        ? result
        : { kind: 'unavailable' };
    },
    async preview(projectId: string, request: FolderPreviewRequest): Promise<unknown> {
      const epoch = epochs.get(projectId) ?? 0;
      const renderer = rendererEpoch;
      const valid = () =>
        !stopped &&
        !closingProjects.has(projectId) &&
        renderer === rendererEpoch &&
        (epochs.get(projectId) ?? 0) === epoch;
      if (!valid()) return { kind: 'unavailable' };
      if (request.mode !== 'stream')
        return unpack(await client.request(projectId, 'media.preview', request));
      return serialize(async () => {
        if (!valid()) return { kind: 'unavailable' };
        if (streams.size >= 10_000 || !(await ensureRoom())) {
          // A full native preview cache cannot change the storage disposition
          // of another asset. Probe the trusted route without admitting a
          // resident snapshot, and preserve only explicit fallback outcomes.
          if (!valid()) return { kind: 'unavailable' };
          const disposition = unpack(
            await client.request(projectId, 'media.preview', {
              assetId: request.assetId,
              mode: 'probe-stream',
              ...(request.draft === undefined ? {} : { draft: request.draft }),
            }),
          );
          return valid() &&
            object(disposition) &&
            (disposition.kind === 'unbound' || disposition.kind === 'not-declared')
            ? { kind: disposition.kind }
            : { kind: 'unavailable' };
        }
        if (!valid()) return { kind: 'unavailable' };
        const value = unpack(await client.request(projectId, 'media.preview', request));
        if (!verified(value)) return value;
        if (!valid()) {
          await releaseWorker(projectId, value.token);
          return { kind: 'unavailable' };
        }
        const token = randomBytes(24).toString('hex');
        streams.set(token, {
          projectId,
          assetId: request.assetId,
          sha256: value.sha256,
          bytes: value.bytes,
          mimeType: value.mimeType,
          workerToken: value.token,
          touched: ++clock,
          controller: new AbortController(),
          readers: new Set(),
          ...(request.draft === undefined ? {} : { draft: { ...request.draft } }),
        });
        return {
          kind: 'stream',
          token,
          sha256: value.sha256,
          bytes: value.bytes,
          mimeType: value.mimeType,
        };
      });
    },
    hasRecoveryPublication(): boolean {
      return recoveryPublications.size > 0;
    },
    waitForRecoveryPublications,
    async discardStock(projectId: string, assetId: string): Promise<boolean> {
      const result = await client.request(projectId, 'media.recovery', {
        action: 'discard-stock',
        assetId,
      });
      return (
        result.ok &&
        object(result.value) &&
        result.value.kind === 'discarded' &&
        result.value.cleanupWarning !== true
      );
    },
    async inspectImport(projectId: string): Promise<unknown> {
      if (stopped || recoveryClosing || closingProjects.has(projectId))
        return { kind: 'unavailable' };
      try {
        const response = await client.request(projectId, 'media.import.inspect', {});
        if (!response.ok || !object(response.value)) return { kind: 'unavailable' };
        if (response.value.kind === 'unbound') return { kind: 'unbound' };
        if (response.value.kind !== 'bound') return { kind: 'unavailable' };
        const result = response.value.value;
        return object(result) &&
          result.kind === 'ready' &&
          typeof result.revision === 'string' &&
          result.revision.length > 0 &&
          result.revision.length <= 256
          ? { kind: 'ready', revision: result.revision }
          : { kind: 'unavailable' };
      } catch {
        return { kind: 'unavailable' };
      }
    },
    async restoreStream(
      projectId: string,
      request: FolderRecoveryRequest,
      mode: boolean | 'import' | 'font' = false,
    ): Promise<unknown> {
      const scope = (action: FolderRecoveryBegin['action']): boolean | 'import' | 'font' =>
        action === 'begin-font-import'
          ? 'font'
          : action === 'begin-import'
            ? 'import'
            : action === 'begin-replacement';
      if (
        request.action === 'begin' ||
        request.action === 'begin-replacement' ||
        request.action === 'begin-import' ||
        request.action === 'begin-font-import'
      ) {
        if (scope(request.action) !== mode) return { kind: 'unavailable' };
      } else {
        const existing = recoveries.get(request.token);
        if (existing !== undefined && scope(existing.request.action) !== mode)
          return { kind: 'unavailable' };
      }
      if (request.action === 'abort') return abortRecovery(projectId, request.token);
      if (stopped || recoveryClosing || closingProjects.has(projectId))
        return { kind: 'unavailable' };
      if (
        request.action === 'begin' ||
        request.action === 'begin-replacement' ||
        request.action === 'begin-import' ||
        request.action === 'begin-font-import'
      ) {
        const epoch = epochs.get(projectId) ?? 0,
          renderer = rendererEpoch;
        let value: unknown;
        try {
          const response = await client.request(projectId, 'media.recovery', request);
          if (!response.ok) return { kind: 'unavailable', cleanupWarning: true };
          value = unpack(response);
        } catch {
          return { kind: 'unavailable', cleanupWarning: true };
        }
        if (!object(value)) return { kind: 'unavailable', cleanupWarning: true };
        if (value.kind === 'stale') return { kind: 'stale' };
        if (
          value.kind !== 'begun' ||
          typeof value.token !== 'string' ||
          !RECOVERY_TOKEN.test(value.token)
        )
          return {
            kind: 'unavailable',
            ...(value.cleanupWarning === true || value.kind === 'begun'
              ? { cleanupWarning: true }
              : {}),
          };
        const token = value.token;
        if (recoveries.has(token)) return { kind: 'unavailable' };
        recoveries.set(token, {
          projectId,
          request,
          busy: false,
          revoked: false,
          finalizing: false,
        });
        if (
          stopped ||
          recoveryClosing ||
          closingProjects.has(projectId) ||
          epoch !== (epochs.get(projectId) ?? 0) ||
          renderer !== rendererEpoch ||
          value.revision !== request.expectedRevision ||
          value.sha256 !== request.sha256 ||
          value.bytes !== request.bytes ||
          value.replacementId !==
            (request.action === 'begin-replacement' ? request.replacementId : undefined) ||
          value.assetId !==
            (request.action === 'begin-import' || request.action === 'begin-font-import'
              ? request.assetId
              : undefined)
        ) {
          const cleanup = await abortRecovery(projectId, token);
          return {
            kind: 'unavailable',
            ...(object(cleanup) && cleanup.kind === 'discarded' ? {} : { cleanupWarning: true }),
          };
        }
        return {
          kind: 'begun',
          token,
          revision: request.expectedRevision,
          sha256: request.sha256,
          bytes: request.bytes,
          ...(request.action === 'begin-replacement'
            ? { replacementId: request.replacementId }
            : request.action === 'begin-import' || request.action === 'begin-font-import'
              ? { assetId: request.assetId }
              : {}),
        };
      }
      const recovery = recoveries.get(request.token);
      if (!recovery || recovery.projectId !== projectId || recovery.revoked || recovery.busy)
        return { kind: 'unavailable' };
      recovery.busy = true;
      const finishing = request.action === 'finish';
      recovery.finalizing = finishing;
      let settlePublication: (() => void) | undefined;
      let publication: Promise<unknown> | undefined;
      if (finishing) {
        publication = new Promise<void>((resolve) => {
          settlePublication = resolve;
        });
        recoveryPublications.add(publication);
      }
      try {
        const response = await client.request(projectId, 'media.recovery', request);
        if (finishing) recovery.revoked = true;
        const bound = response.ok && object(response.value) && response.value.kind === 'bound';
        const value =
          request.action === 'finish'
            ? bound
              ? response.value.value
              : undefined
            : response.ok
              ? response.value
              : undefined;
        if (!object(value)) {
          if (finishing) {
            recovery.finalizing = false;
            // The outcome remains unknown. Abort discards staging only, never
            // published original bytes, and is attempted after the finish reply.
            const cleanup = await abortRecovery(projectId, request.token);
            return {
              kind: 'unavailable',
              ...(object(cleanup) && cleanup.kind === 'discarded' ? {} : { cleanupWarning: true }),
            };
          }
          return { kind: 'unavailable' };
        }
        if (request.action === 'append') {
          if (
            !recovery.revoked &&
            value.kind === 'appended' &&
            typeof value.nextOffset === 'number' &&
            Number.isSafeInteger(value.nextOffset) &&
            value.nextOffset > request.offset &&
            value.nextOffset <= recovery.request.bytes
          )
            return { kind: 'appended', nextOffset: value.nextOffset };
          return {
            kind: 'unavailable',
            ...(value.cleanupWarning === true ? { cleanupWarning: true } : {}),
          };
        }
        const warning = value.cleanupWarning === true ? { cleanupWarning: true } : {};
        if (
          value.cleanupWarning !== true &&
          (value.kind === 'restored' ||
            value.kind === 'imported' ||
            value.kind === 'added' ||
            value.kind === 'stale' ||
            value.kind === 'unavailable')
        )
          recoveries.delete(request.token);
        if (
          value.revision === recovery.request.expectedRevision &&
          value.sha256 === recovery.request.sha256 &&
          value.bytes === recovery.request.bytes
        ) {
          if (
            (recovery.request.action === 'begin-import' ||
              recovery.request.action === 'begin-font-import') &&
            value.kind === 'added' &&
            value.assetId === recovery.request.assetId
          )
            return {
              kind: 'added',
              revision: value.revision,
              sha256: value.sha256,
              bytes: value.bytes,
              assetId: value.assetId,
              ...warning,
            };
          if (recovery.request.action === 'begin' && value.kind === 'restored')
            return {
              kind: 'restored',
              revision: value.revision,
              sha256: value.sha256,
              bytes: value.bytes,
              ...warning,
            };
          if (
            recovery.request.action === 'begin-replacement' &&
            value.kind === 'imported' &&
            value.replacementId === recovery.request.replacementId
          )
            return {
              kind: 'imported',
              revision: value.revision,
              sha256: value.sha256,
              bytes: value.bytes,
              replacementId: value.replacementId,
              ...warning,
            };
        }
        return { kind: value.kind === 'stale' ? 'stale' : 'unavailable', ...warning };
      } catch {
        if (finishing) {
          recovery.finalizing = false;
          recovery.revoked = true;
          const cleanup = await abortRecovery(projectId, request.token);
          return {
            kind: 'unavailable',
            ...(object(cleanup) && cleanup.kind === 'discarded' ? {} : { cleanupWarning: true }),
          };
        }
        return { kind: 'unavailable' };
      } finally {
        recovery.busy = false;
        recovery.finalizing = false;
        if (publication !== undefined) recoveryPublications.delete(publication);
        settlePublication?.();
      }
    },
    async restoreOriginal(
      projectId: string,
      request: { assetId: string; expectedRevision: string; dataBase64: string },
    ): Promise<unknown> {
      const response = await client.request(projectId, 'media.restore-original', request);
      if (!response.ok) return { kind: 'unavailable' };
      const result = response.value as { kind?: unknown; value?: unknown } | undefined;
      return result?.kind === 'bound' ? result.value : { kind: 'unavailable' };
    },
    async importReplacement(
      projectId: string,
      request: FolderReplacementRequest,
    ): Promise<unknown> {
      const response = await client.request(projectId, 'media.import-replacement', request);
      if (!response.ok) return { kind: 'unavailable' };
      const result = response.value as { kind?: unknown; value?: unknown } | undefined;
      return result?.kind === 'bound' ? result.value : { kind: 'unavailable' };
    },
    async importLocalFile(
      projectId: string,
      request: {
        readonly filePath: string;
        readonly assetId: string;
        readonly expectedRevision: string;
        readonly mediaKind: 'audio' | 'video' | 'image';
        readonly displayName: string;
        readonly mimeType: string;
      },
    ): Promise<unknown> {
      if (stopped || recoveryClosing || closingProjects.has(projectId))
        return { kind: 'unavailable' };
      try {
        const response = await client.request(projectId, 'media.import-local-file', request);
        if (!response.ok) return { kind: 'unavailable' };
        const value = unpack(response);
        return object(value) ? value : { kind: 'unavailable' };
      } catch {
        return { kind: 'unavailable' };
      }
    },
    async softTrashFolder(projectId: string, reason?: string): Promise<unknown> {
      const response = await client.request(
        projectId,
        'folder.trash',
        reason === undefined ? {} : { reason },
      );
      if (!response.ok) return { kind: 'error', code: response.code };
      return response.value;
    },
    async restoreTrashedFolder(
      projectId: string,
      trashId: string,
      onCollision?: 'refuse' | 'rename',
    ): Promise<unknown> {
      const response = await client.request(
        projectId,
        'folder.restore',
        onCollision === undefined ? { trashId } : { trashId, onCollision },
      );
      if (!response.ok) return { kind: 'error', code: response.code };
      return response.value;
    },
    async permanentlyDeleteTrashedFolder(
      projectId: string,
      trashId: string,
      expectedProjectId?: string,
      expectedManifestSha256?: string,
    ): Promise<unknown> {
      const response = await client.request(projectId, 'folder.delete-permanently', {
        trashId,
        ...(expectedProjectId === undefined ? {} : { expectedProjectId }),
        ...(expectedManifestSha256 === undefined ? {} : { expectedManifestSha256 }),
      });
      if (!response.ok) return { kind: 'error', code: response.code };
      return response.value;
    },
    async rebuildLibraryIndex(): Promise<unknown> {
      const response = await client.request('worker-control', 'library.rebuild-index', {});
      if (!response.ok) return { kind: 'error', code: response.code };
      return response.value;
    },
    async relinkMissingMediaByFingerprint(
      projectId: string,
      payload: {
        readonly assetId?: string;
        readonly searchDirectories?: readonly string[];
        readonly candidateFiles?: readonly string[];
        readonly expectedRevision?: string;
      },
    ): Promise<unknown> {
      const response = await client.request(projectId, 'media.relink-fingerprint', payload);
      if (!response.ok) return { kind: 'error', code: response.code };
      return response.value;
    },
    async createSavedVersion(
      projectId: string,
      payload: {
        readonly label: string;
        readonly pinned?: boolean;
        readonly maxVersions?: number;
        readonly expectedRevision?: string;
      },
    ): Promise<unknown> {
      const response = await client.request(projectId, 'versions.create', payload);
      if (!response.ok) return { kind: 'error', code: response.code };
      return response.value;
    },
    async listSavedVersions(projectId: string): Promise<unknown> {
      const response = await client.request(projectId, 'versions.list', {});
      if (!response.ok) return { kind: 'error', code: response.code };
      return response.value;
    },
    async restoreSavedVersion(
      projectId: string,
      payload: {
        readonly versionId: string;
        readonly expectedRevision?: string;
        readonly preserveLabel?: string;
      },
    ): Promise<unknown> {
      const response = await client.request(projectId, 'versions.restore', payload);
      if (!response.ok) return { kind: 'error', code: response.code };
      return response.value;
    },
    async close(projectId: string): Promise<unknown> {
      if (closingProjects.has(projectId)) return { kind: 'pending' };
      closingProjects.add(projectId);
      savedOriginals.revoke(projectId);
      revokeProxies(projectId);
      for (const recovery of recoveries.values())
        if (recovery.projectId === projectId) recovery.revoked = true;
      try {
        await proresPreviews.releaseProject(projectId);
        await invalidateProject(projectId);
        return await serialize(async () => {
          const response = await client.request(projectId, 'close', {});
          if (!response.ok) return { kind: 'error', code: response.code };
          for (const [token, stream] of streams)
            if (stream.projectId === projectId) streams.delete(token);
          for (const [token, recovery] of recoveries)
            if (recovery.projectId === projectId) recoveries.delete(token);
          return response.value;
        });
      } finally {
        closingProjects.delete(projectId);
      }
    },
  };
}
