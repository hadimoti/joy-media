import { claimApprovedHeadAdmission } from './approved-head-admission.js';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  ensureProjectDocumentSchema,
  SqliteProjectDocumentStore,
  type ProjectDocumentWrite,
} from './project-documents.js';
import {
  createFolderProject,
  importProjectFolderAsset,
  MAX_FOLDER_ORIGINAL_BYTES,
  openProjectFolder,
  openProjectFolderDiscover,
  projectDirectoryIdentity,
  resolveNonSymlinkRealPath,
  sameCanonicalRealPath,
  assertCanonicalSubtreeSafe,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  SqliteJoyCodeSessionStore,
  executeSqliteProjectCommand,
  readExactSqliteProjectCommandReceipt,
  validatePreparedTrackColorPlan,
  preparedTrackColorCommand,
  compilePreparedTrackColor,
  PreparedTrackColorPreviewError,
  undoSqliteProjectCommand,
  redoSqliteProjectCommand,
  validateCommandEnvelope,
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
  type ProjectFolderBinding,
  type ProjectFolderHandle,
  type ProjectHead,
  type ProjectHeadCommitRequest,
  type PreparedTrackColorPlan,
  PAIRED_EDIT_OFFER_LIFETIME_MS,
  PAIRED_EDIT_SESSION_ID,
  type PairedEditHandoff,
} from '@joy-media/project-persistence/desktop';
import {
  isProjectFolderWorkerRequest,
  ProjectFolderServiceError,
  type ProjectFolderOperation,
  type ProjectFolderWorkerRequest,
  type ProjectFolderWorkerResponse,
} from './project-folder-worker-protocol.js';

import {
  parseFolderPreviewRequest,
  readFolderPreview,
  parseFolderRestoreRequest,
  restoreFolderOriginal,
  parseFolderReplacementRequest,
  importFolderReplacement,
} from './project-folder-preview.js';

import {
  FolderPreviewSnapshots,
  FOLDER_PREVIEW_TOKEN,
} from './project-folder-preview-snapshots.js';
import { readFolderFont } from './project-folder-font.js';
import {
  parseSavedOriginalRequest,
  SavedFolderOriginals,
  SAVED_ORIGINAL_TOKEN,
} from './saved-folder-original.js';
import {
  recoverStockParts,
  commitWithStockOriginals,
  STOCK_FOLDER_ID,
} from './stock-original-transaction.js';
import { FolderRecoveryUploads, parseFolderRecoveryRequest } from './project-folder-recovery.js';
import {
  prepareSelectedFolderPackage,
  createFolderPackagePublication,
} from './project-folder-package.js';
import {
  joyCodeProjectSessionHandlers,
  joyCodeProjectSessionUnavailable,
  type JoyCodeProjectSessionAction,
} from './joy-code-session-ipc.js';
import { parseFolderDuplicateRequest } from '@joy-media/project-persistence';
import { duplicateSavedFolder } from './project-folder-duplicate.js';
import { FolderProxyCache } from './project-folder-proxy.js';
import { FolderProxyJobs } from './project-folder-proxy-jobs.js';
import { PairedEditGrantStore, validatePairedEditRequest } from './paired-edit-guard.js';
import { createPairedEditCertificate } from './paired-edit-certificate.js';
import { listenPairedEdit } from './paired-edit-tls.js';
import { dispatchPairedTitleEdit, type IssuedTitlePlans } from './paired-title-edit.js';
import {
  createSavedVersion,
  listSavedVersions,
  permanentlyDeleteTrashedProjectFolder,
  rebuildProjectLibraryIndex,
  relinkMissingMediaByFingerprint,
  restoreSavedVersion,
  restoreTrashedProjectFolder,
  softTrashProjectFolder,
} from './project-folder-lifecycle.js';

type Handler = (request: ProjectFolderWorkerRequest) => Promise<unknown>;
type Handlers = Partial<Record<ProjectFolderOperation, Handler>>;

type ProjectFolderQueueClass = 'normal' | 'deferrable-preview' | 'fast-read';

export function createProjectFolderQueue() {
  interface QueueState {
    running: boolean;
    readonly pending: Array<{
      readonly queueClass: ProjectFolderQueueClass;
      readonly run: () => void;
    }>;
  }
  const queues = new Map<string, QueueState>();
  const pump = (projectId: string, state: QueueState) => {
    if (state.running) return;
    const next = state.pending.shift();
    if (next === undefined) {
      if (queues.get(projectId) === state) queues.delete(projectId);
      return;
    }
    state.running = true;
    next.run();
  };
  return <T>(
    projectId: string,
    work: () => Promise<T>,
    queueClass: ProjectFolderQueueClass = 'normal',
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let state = queues.get(projectId);
      if (state === undefined) {
        state = { running: false, pending: [] };
        queues.set(projectId, state);
      }
      const item = {
        queueClass,
        run: () => {
          void Promise.resolve()
            .then(work)
            .then(resolve, reject)
            .finally(() => {
              state.running = false;
              pump(projectId, state);
            });
        },
      };
      if (queueClass === 'fast-read') {
        // Read-only head and original verification may precede queued read-only
        // preview materializations without ever reordering ahead of writes,
        // releases, or other non-preview operations.
        let insertAt = state.pending.length;
        while (insertAt > 0 && state.pending[insertAt - 1]!.queueClass === 'deferrable-preview') {
          insertAt -= 1;
        }
        state.pending.splice(insertAt, 0, item);
      } else {
        state.pending.push(item);
      }
      pump(projectId, state);
    });
}

/**
 * Dispatches only explicitly installed operations and orders each project's work.
 * Handlers must validate their own payload, resolve trusted locators, and enforce
 * project identity and lease. The envelope alone does not grant access.
 */
export function createProjectFolderWorkerDispatcher(
  handlers: Handlers,
  enqueue = createProjectFolderQueue(),
) {
  return async (value: unknown): Promise<ProjectFolderWorkerResponse | undefined> => {
    if (!isProjectFolderWorkerRequest(value)) return undefined;
    const handler = handlers[value.operation];
    if (handler === undefined) {
      return { version: 1, requestId: value.requestId, ok: false, code: 'unavailable' };
    }
    const isReadOnlyJoyCodeSession =
      value.operation === 'joy-code.project-session' &&
      typeof value.payload === 'object' &&
      value.payload !== null &&
      !Array.isArray(value.payload) &&
      (value.payload as { action?: unknown }).action === 'read';
    const queueClass: ProjectFolderQueueClass =
      value.operation === 'media.preview' || value.operation === 'media.preview.access'
        ? 'deferrable-preview'
        : value.operation === 'head.read' ||
            value.operation === 'head.inspect' ||
            value.operation === 'lifecycle.read' ||
            value.operation === 'media.export.original' ||
            value.operation === 'media.export.original.access' ||
            value.operation === 'media.export.original.live' ||
            isReadOnlyJoyCodeSession
          ? 'fast-read'
          : 'normal';

    return enqueue(
      value.projectId,
      async (): Promise<ProjectFolderWorkerResponse> => {
        try {
          const response = await handler(value);
          return { version: 1, requestId: value.requestId, ok: true, value: response };
        } catch (error) {
          // Return only known domain classifications, never filesystem exception text or paths.
          if (error instanceof ProjectFolderShutdownError)
            return {
              version: 1,
              requestId: value.requestId,
              ok: false,
              code: 'shutdown-failed',
              failures: error.failures,
            };
          if (error instanceof StaleProjectHeadError)
            return {
              version: 1,
              requestId: value.requestId,
              ok: false,
              code: 'stale',
              currentRevision: error.currentRevision,
            };
          const code =
            error instanceof ProjectFolderServiceError
              ? error.code
              : error instanceof ProjectHeadRequestConflictError
                ? 'request-conflict'
                : error instanceof ProjectHeadRequestRetiredError
                  ? 'request-retired'
                  : error instanceof ProjectHeadTrashedError
                    ? 'trashed'
                    : error instanceof ProjectHeadPublicationInProgressError
                      ? 'publication-in-progress'
                      : error instanceof ProjectLifecycleConflictError
                        ? 'lifecycle-conflict'
                        : error instanceof InvalidProjectHeadInputError
                          ? 'invalid-input'
                          : 'operation-failed';
          return { version: 1, requestId: value.requestId, ok: false, code };
        }
      },
      queueClass,
    );
  };
}

interface FolderSession {
  readonly handle: ProjectFolderHandle;
  readonly heads?: SqliteProjectHeadStore;
}
interface PreparedColorAttempt {
  readonly projectId: string;
  readonly attemptId: string;
  readonly plan: PreparedTrackColorPlan;
  readonly deadline: number;
  receiptDeadline?: number;
  phase: 'inspecting' | 'ready' | 'submitted';
  session?: FolderSession;
  binding?: ProjectFolderBinding;
  bindingFence?: string;
  generation?: number;
  attributedRevision?: string;
}
type CloseFailure = { readonly projectId?: string; readonly phase: 'head' | 'folder' | 'catalog' };
class ProjectFolderShutdownError extends Error {
  constructor(readonly failures: CloseFailure[]) {
    super('Project folder shutdown failed');
  }
}

/** Attempt all cleanup steps, retaining each failed phase without exposing host paths. */
export async function closeProjectFolderSessions(
  sessions: Map<string, FolderSession>,
  closeCatalog: () => void,
): Promise<void> {
  const failures: CloseFailure[] = [];
  for (const [projectId, session] of sessions) {
    try {
      session.heads?.close();
    } catch {
      failures.push({ projectId, phase: 'head' });
    }
    try {
      await session.handle.close();
    } catch {
      failures.push({ projectId, phase: 'folder' });
    }
    sessions.delete(projectId);
  }
  try {
    closeCatalog();
  } catch {
    failures.push({ phase: 'catalog' });
  }
  if (failures.length > 0) throw new ProjectFolderShutdownError(failures);
}

interface WorkerConfiguration {
  readonly catalogPath: string;
  readonly projectsRoot: string;
  readonly previewScratchRoot?: string;
}

const MAX_PAIRED_OFFERS = 16;
const PREPARED_COLOR_RECEIPT_LIFETIME_MS = 5 * 60_000;
const PAIRED_REVISION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const COMMAND_BINDING_FENCE = /^[a-f0-9]{64}$/u;
const pairedEditUnavailable = () => new ProjectFolderServiceError('paired-edit-unavailable');

// This is a stable comparison token, not a secret or an authorization grant.
// The explicit ordering avoids depending on catalog JSON property order.
function commandBindingFence(
  projectId: string,
  root: string,
  binding: ProjectFolderBinding,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'joy-folder-command-binding-v1',
        projectId,
        root,
        binding.version,
        binding.scheme,
        ...(['root', 'assets', 'database', 'anchor'] as const).flatMap((key) => [
          binding[key].dev,
          binding[key].ino,
          binding[key].birthtimeNs,
        ]),
      ]),
    )
    .digest('hex');
}

/** Only the main process may supply configuration; renderer messages never supply paths. */
export function createProjectFolderWorkerRuntime(
  config: WorkerConfiguration,
  proxyGenerator?: (
    source: Uint8Array,
    sha256: string,
    height: number,
    signal: AbortSignal,
  ) => Promise<Uint8Array>,
) {
  let catalog = new SqliteProjectFolderCatalog(config.catalogPath);
  const sessions = new Map<string, FolderSession>();
  const snapshots = new FolderPreviewSnapshots();
  const recovery = new FolderRecoveryUploads(config.previewScratchRoot);
  const previewCancellation = new AbortController();
  const savedOriginals = new SavedFolderOriginals(
    previewCancellation.signal,
    config.previewScratchRoot,
  );
  const proxies = new FolderProxyCache(config.previewScratchRoot);
  const proxyJobs = new FolderProxyJobs();
  const proxySources = new Map<string, string>();
  const proxyPreparations = new Set<Promise<unknown>>();
  const enqueue = createProjectFolderQueue();
  const pairedOffers = new Map<string, () => Promise<void>>();
  const pairedDrains = new Set<Promise<void>>();
  const pairedPlans = new WeakMap<FolderSession, IssuedTitlePlans>();
  const pairedOfferIds = new WeakMap<FolderSession, string>();
  // At most one outstanding approval per project. The ticket and immutable
  // validated plan remain private to the trusted parent and this worker.
  const preparedColors = new Map<string, PreparedColorAttempt>();
  // A consumed ticket can leave a bounded read-only reconciliation handle.
  // It never grants permission to execute or retry the command.
  const preparedColorReceipts = new Map<string, PreparedColorAttempt>();
  let shuttingDown = false;

  const cancelPreparedColor = (projectId: string, attemptId?: string, preserveReceipt = false) => {
    const attempt = preparedColors.get(projectId);
    if (attempt !== undefined && (attemptId === undefined || attempt.attemptId === attemptId))
      preparedColors.delete(projectId);
    if (!preserveReceipt) {
      for (const [id, candidate] of preparedColorReceipts)
        if (candidate.projectId === projectId && (attemptId === undefined || id === attemptId))
          preparedColorReceipts.delete(id);
    }
  };
  const activePreparedColor = (
    attempt: PreparedColorAttempt,
    phase: PreparedColorAttempt['phase'],
  ) => {
    if (
      shuttingDown ||
      preparedColors.get(attempt.projectId) !== attempt ||
      attempt.phase !== phase ||
      performance.now() >= attempt.deadline
    )
      throw pairedEditUnavailable();
  };
  const preparedColorId = (payload: unknown): string | undefined => {
    if (
      typeof payload !== 'object' ||
      payload === null ||
      Array.isArray(payload) ||
      Object.keys(payload).length !== 1
    )
      return undefined;
    const id = (payload as Record<string, unknown>).attemptId;
    return typeof id === 'string' && PAIRED_EDIT_SESSION_ID.test(id) ? id : undefined;
  };

  const inPairedSession = async <T>(
    projectId: string,
    session: FolderSession,
    binding: ProjectFolderBinding,
    write: boolean,
    action: (database: DatabaseSync, head: ProjectHead, generation: number) => T,
  ): Promise<T> => {
    const changed = () => {
      pairedPlans.delete(session);
      return pairedEditUnavailable();
    };
    if (shuttingDown || sessions.get(projectId) !== session) throw changed();
    const result = await withProjectFolderOperation(
      session.handle,
      projectId,
      write,
      (database) => {
        const locator = catalog.projectDisposition(projectId);
        if (
          locator.kind !== 'bound' ||
          locator.record.root !== session.handle.root ||
          locator.record.binding === undefined ||
          !sameProjectFolderBinding(locator.record.binding, binding)
        )
          throw changed();
        const state = readSavedProjectLifecycleFromDatabase(database, projectId);
        if (
          state.kind !== 'found' ||
          state.state !== 'active' ||
          !PAIRED_REVISION.test(state.head.revision)
        )
          throw changed();
        return action(database, state.head, state.generation);
      },
    );
    if (!result.ok) throw changed();
    return result.value;
  };

  const offerPairedEdit: Handler = async ({ projectId, payload }) => {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload))
      throw pairedEditUnavailable();
    const { offerId, expectedRevision, mode, approvedFrame } = payload as Record<string, unknown>;
    const preparedTitle = mode === 'prepared-title';
    const humanColor = mode === 'human-color';
    if (
      (mode !== undefined && !preparedTitle && !humanColor) ||
      Object.keys(payload).length !== (humanColor ? 4 : preparedTitle ? 3 : 2) ||
      typeof offerId !== 'string' ||
      !PAIRED_EDIT_SESSION_ID.test(offerId) ||
      typeof expectedRevision !== 'string' ||
      !PAIRED_REVISION.test(expectedRevision)
    )
      throw pairedEditUnavailable();
    if (humanColor) {
      if (
        typeof approvedFrame !== 'string' ||
        !validatePairedEditRequest(approvedFrame, {
          projectId,
          bindingId: 'approved',
          sessionId: offerId,
        })
      )
        throw pairedEditUnavailable();
      const approved = JSON.parse(approvedFrame) as { verb?: unknown; expectedRevision?: unknown };
      if (approved.verb !== 'track-color' || approved.expectedRevision !== expectedRevision)
        throw pairedEditUnavailable();
    }
    let session = sessions.get(projectId);
    if (shuttingDown || !session) throw pairedEditUnavailable();
    // The trusted parent requests an upgrade only after the native prompt.
    if (preparedTitle && session.heads === undefined) throw pairedEditUnavailable();
    const captured = captureProjectFolderBinding(session.handle);
    if (!captured.ok) throw pairedEditUnavailable();
    const bound = await inPairedSession(
      projectId,
      session,
      captured.value,
      false,
      (_database, head, generation) => ({ revision: head.revision, generation }),
    );
    if (bound.revision !== expectedRevision) throw new StaleProjectHeadError(bound.revision);
    if (humanColor && session.handle.mode !== 'write') {
      const disposition = catalog.projectDisposition(projectId);
      if (
        disposition.kind !== 'bound' ||
        disposition.record.binding === undefined ||
        disposition.record.root !== session.handle.root ||
        !sameProjectFolderBinding(disposition.record.binding, captured.value)
      )
        throw pairedEditUnavailable();
      const fence = commandBindingFence(projectId, disposition.record.root, captured.value);
      const upgraded = await getSession(projectId, true, fence);
      if (!upgraded?.heads || upgraded.handle.mode !== 'write') throw pairedEditUnavailable();
      const rechecked = await inPairedSession(
        projectId,
        upgraded,
        captured.value,
        false,
        (_database, head, generation) => ({ revision: head.revision, generation }),
      );
      if (rechecked.generation !== bound.generation) throw pairedEditUnavailable();
      if (rechecked.revision !== bound.revision)
        throw new StaleProjectHeadError(rechecked.revision);
      session = upgraded;
    }
    if (humanColor && !session.heads) throw pairedEditUnavailable();
    const previous = pairedOffers.get(projectId);
    if (
      shuttingDown ||
      pairedOfferIds.get(session) === offerId ||
      (!previous && pairedOffers.size >= MAX_PAIRED_OFFERS)
    )
      throw pairedEditUnavailable();
    const material = createPairedEditCertificate();
    void previous?.();

    const scope = { projectId, bindingId: randomUUID(), sessionId: offerId };
    const grants = new PairedEditGrantStore();
    const deadline = performance.now() + PAIRED_EDIT_OFFER_LIFETIME_MS;
    const listener = listenPairedEdit({
      ...material,
      scope,
      grants,
      dispatch: (frame, signal) => {
        // TLS has checked the frame shape and consumed its grant. Refuse unsupported
        // operations before entering the project queue or reading its head.
        if (humanColor && frame !== approvedFrame) return Promise.reject(pairedEditUnavailable());
        const request = JSON.parse(frame) as {
          verb: 'prepare' | 'apply' | 'undo' | 'track-color';
          expectedRevision?: string;
          requestId?: string;
          compositionId?: string;
          trackId?: string;
          color?: string;
          operation?: { kind: string };
          plan?: { operation: { kind: string } };
        };
        if (
          humanColor ? request.verb !== 'track-color' : !preparedTitle && request.verb !== 'prepare'
        )
          return Promise.reject(pairedEditUnavailable());
        const kind =
          request.verb === 'track-color'
            ? undefined
            : request.verb === 'prepare'
              ? request.operation?.kind
              : request.plan?.operation.kind;
        if (preparedTitle && kind !== 'text.insertTemplate')
          return Promise.resolve(JSON.stringify({ kind: 'unsupported-operation' }));
        return enqueue(projectId, async () => {
          const assertActive = () => {
            if (
              signal.aborted ||
              shuttingDown ||
              pairedOffers.get(projectId) !== revoke ||
              performance.now() >= deadline
            )
              throw pairedEditUnavailable();
          };
          assertActive();
          try {
            const response = await inPairedSession(
              projectId,
              session,
              captured.value,
              humanColor || (preparedTitle && request.verb !== 'prepare'),
              (database, head, generation) => {
                if (generation !== bound.generation) {
                  pairedPlans.delete(session);
                  throw pairedEditUnavailable();
                }
                assertActive();
                if (humanColor) {
                  if (
                    request.verb !== 'track-color' ||
                    request.expectedRevision !== bound.revision ||
                    !request.requestId ||
                    !request.compositionId ||
                    !request.trackId ||
                    !request.color ||
                    !session.heads
                  )
                    throw pairedEditUnavailable();
                  const command = {
                    projectId,
                    expectedRevision: request.expectedRevision,
                    requestId: request.requestId,
                    actor: { type: 'human' as const, id: 'desktop' },
                    command: {
                      type: 'timeline.setTrackLabelColor' as const,
                      payload: {
                        compositionId: request.compositionId,
                        trackId: request.trackId,
                        ...(request.color === 'default' ? {} : { labelColor: request.color }),
                      },
                    },
                  };
                  validateCommandEnvelope(
                    command as Parameters<typeof executeSqliteProjectCommand>[1],
                  );
                  assertActive();
                  try {
                    const receipt = executeSqliteProjectCommand(
                      session.heads,
                      command as Parameters<typeof executeSqliteProjectCommand>[1],
                    );
                    return JSON.stringify({ ok: true, value: { kind: 'bound', value: receipt } });
                  } catch (error) {
                    if (error instanceof StaleProjectHeadError)
                      return JSON.stringify({
                        ok: false,
                        code: 'stale',
                        currentRevision: error.currentRevision,
                      });
                    throw error;
                  }
                }
                if (!preparedTitle)
                  return JSON.stringify(
                    head.revision === bound.revision
                      ? { kind: 'revision-verified', revision: bound.revision }
                      : { kind: 'stale', currentRevision: head.revision },
                  );
                let issued = pairedPlans.get(session);
                if (issued === undefined) {
                  issued = new Map();
                  pairedPlans.set(session, issued);
                }
                return JSON.stringify(
                  dispatchPairedTitleEdit({
                    request,
                    database,
                    head,
                    generation,
                    offerRevision: bound.revision,
                    issued,
                    assertActive,
                  }),
                );
              },
            );
            assertActive();
            return response;
          } catch (error) {
            void revoke();
            throw error;
          }
        });
      },
    });
    // listenPairedEdit creates the TLS context synchronously before awaiting bind.
    material.key.fill(0);
    let closing: Promise<void> | undefined;
    const revoke = () => {
      if (closing !== undefined) return closing;
      if (pairedOffers.get(projectId) === revoke) pairedOffers.delete(projectId);
      grants.close();
      clearTimeout(expiry);
      closing = listener.then(
        (server) => server.close(),
        () => undefined,
      );
      pairedDrains.add(closing);
      const drain = closing;
      void drain.then(() => pairedDrains.delete(drain));
      return closing;
    };
    const expiry = setTimeout(() => {
      void revoke();
    }, PAIRED_EDIT_OFFER_LIFETIME_MS);
    expiry.unref();
    pairedOffers.set(projectId, revoke);
    pairedOfferIds.set(session, offerId);
    try {
      const { port, fingerprint } = await listener;
      if (shuttingDown || pairedOffers.get(projectId) !== revoke || performance.now() >= deadline)
        throw pairedEditUnavailable();
      const handoff: PairedEditHandoff = {
        version: 1,
        projectId,
        sessionId: offerId,
        port,
        fingerprint,
        grant: grants.issue(scope),
      };
      return { kind: 'offer', handoff };
    } catch {
      void revoke();
      throw pairedEditUnavailable();
    }
  };

  const revokePairedEdit = ({ projectId, payload }: ProjectFolderWorkerRequest) => {
    if (typeof payload !== 'object' || payload === null) throw pairedEditUnavailable();
    const { offerId, retainPlans } = payload as { offerId?: unknown; retainPlans?: unknown };
    if (
      typeof offerId !== 'string' ||
      !PAIRED_EDIT_SESSION_ID.test(offerId) ||
      (retainPlans !== undefined && retainPlans !== true) ||
      Object.keys(payload).length !== (retainPlans === true ? 2 : 1)
    )
      throw pairedEditUnavailable();
    const session = sessions.get(projectId);
    if (session !== undefined && pairedOfferIds.get(session) === offerId) {
      const closing = pairedOffers.get(projectId)?.();
      pairedOfferIds.delete(session);
      // An action closes its one-use transport. An explicit revocation also drops plan authorization.
      if (retainPlans !== true) pairedPlans.delete(session);
      return closing;
    }
  };

  const getSession = async (
    projectId: string,
    write: boolean,
    expectedBindingFence?: string,
  ): Promise<FolderSession | undefined> => {
    const existing = sessions.get(projectId);
    const disposition = catalog.projectDisposition(projectId);
    const invalidatePairing = () => {
      void pairedOffers.get(projectId)?.();
      if (existing !== undefined) pairedPlans.delete(existing);
    };
    if (disposition.kind === 'pending') {
      invalidatePairing();
      throw new ProjectFolderServiceError('recovery');
    }
    if (disposition.kind === 'trashed') {
      invalidatePairing();
      throw new ProjectFolderServiceError('wrong-project');
    }
    if (disposition.kind === 'unbound') {
      invalidatePairing();
      if (existing !== undefined) throw new ProjectFolderServiceError('changed');
      return undefined;
    }
    const locator = disposition.record;
    if (locator.binding === undefined) {
      invalidatePairing();
      throw new ProjectFolderServiceError('changed');
    }
    // Refuse before opening a replacement writable folder or initializing its schema.
    if (
      expectedBindingFence !== undefined &&
      commandBindingFence(projectId, locator.root, locator.binding) !== expectedBindingFence
    ) {
      // Preserve the existing pairing invalidation when the cached session,
      // rather than only this request, has become detached from the catalog.
      if (existing !== undefined) {
        const captured = captureProjectFolderBinding(existing.handle);
        if (
          !captured.ok ||
          locator.root !== existing.handle.root ||
          !sameProjectFolderBinding(locator.binding, captured.value)
        )
          invalidatePairing();
      }
      throw new ProjectFolderServiceError('changed');
    }
    if (existing !== undefined) {
      const captured = captureProjectFolderBinding(existing.handle);
      if (!captured.ok) {
        invalidatePairing();
        throw new ProjectFolderServiceError(captured.code);
      }
      if (!sameProjectFolderBinding(locator.binding, captured.value)) {
        invalidatePairing();
        throw new ProjectFolderServiceError('changed');
      }
      if (!write || existing.handle.mode === 'write') return existing;
      invalidatePairing();
      await existing.handle.close();
      sessions.delete(projectId);
    }
    let opened = await openProjectFolder(
      locator.root,
      projectId,
      write ? 'write' : 'read-only',
      undefined,
      locator.binding,
    );
    let recoveredAsWrite = false;
    // After an unclean exit or crash, an orphaned -wal/-shm sidecar makes read-only
    // immutable open return 'busy'. Attempt a writable open: if another live process holds
    // the exclusive anchor lease it still returns 'busy'; otherwise SQLite recovers the WAL.
    if (!opened.ok && !write && opened.code === 'busy') {
      const recovered = await openProjectFolder(
        locator.root,
        projectId,
        'write',
        undefined,
        locator.binding,
      );
      if (recovered.ok) {
        opened = recovered;
        recoveredAsWrite = true;
      }
    }
    if (!opened.ok) throw new ProjectFolderServiceError(opened.code);
    try {
      const captured = captureProjectFolderBinding(opened.value);
      if (!captured.ok) throw new ProjectFolderServiceError(captured.code);
      if (!sameProjectFolderBinding(locator.binding, captured.value))
        throw new ProjectFolderServiceError('changed');
      if (!write && !recoveredAsWrite) {
        const session = { handle: opened.value };
        sessions.set(projectId, session);
        return session;
      }
      const attached = await withProjectFolderOperation(
        opened.value,
        projectId,
        true,
        (database) => {
          recoverStockParts(opened.value, config.catalogPath);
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
    expectedBindingFence?: string,
  ): Promise<unknown> => {
    const session = await getSession(request.projectId, write, expectedBindingFence);
    if (session === undefined) return { kind: 'unbound' };
    const result = await withProjectFolderOperation(
      session.handle,
      request.projectId,
      write,
      (database) => action(session, database),
    );
    if (!result.ok) throw new ProjectFolderServiceError(result.code);
    return { kind: 'bound', value: result.value };
  };

  // The caller retains the original fence with the entire request, including
  // after an uncertain result. Recheck it while holding the folder token.
  const inCommandSession = (
    request: ProjectFolderWorkerRequest,
    write: boolean,
    expectedBindingFence: string | undefined,
    action: (session: FolderSession, bindingFence: string) => unknown,
  ) =>
    inSession(
      request,
      write,
      (session) => {
        const disposition = catalog.projectDisposition(request.projectId);
        if (disposition.kind === 'pending') throw new ProjectFolderServiceError('recovery');
        if (
          sessions.get(request.projectId) !== session ||
          disposition.kind !== 'bound' ||
          disposition.record.root !== session.handle.root ||
          disposition.record.binding === undefined
        )
          throw new ProjectFolderServiceError('changed');
        const captured = captureProjectFolderBinding(session.handle);
        if (!captured.ok) throw new ProjectFolderServiceError(captured.code);
        if (!sameProjectFolderBinding(disposition.record.binding, captured.value))
          throw new ProjectFolderServiceError('changed');
        const bindingFence = commandBindingFence(
          request.projectId,
          disposition.record.root,
          captured.value,
        );
        if (expectedBindingFence !== undefined && bindingFence !== expectedBindingFence)
          throw new ProjectFolderServiceError('changed');
        return action(session, bindingFence);
      },
      expectedBindingFence,
    );

  const currentExportBinding = (session: FolderSession): ProjectFolderBinding | undefined => {
    if (shuttingDown || sessions.get(session.handle.projectId) !== session) return;
    const disposition = catalog.projectDisposition(session.handle.projectId);
    if (disposition.kind !== 'bound' || disposition.record.binding === undefined) return;
    const captured = captureProjectFolderBinding(session.handle);
    if (captured.ok && sameProjectFolderBinding(disposition.record.binding, captured.value))
      return captured.value;
  };

  const commitHead = async (
    session: FolderSession,
    commit: ProjectHeadCommitRequest,
    undo: boolean,
    admission?: Int32Array,
  ) => {
    const result = commitWithStockOriginals(
      session.handle,
      session.heads!,
      commit,
      undo,
      recovery.stock,
      config.catalogPath,
      admission === undefined ? undefined : () => claimApprovedHeadAdmission(admission),
    );
    for (const id of Object.keys(commit.bundle.visual.assets))
      if (STOCK_FOLDER_ID.test(id)) await recovery.discardStock(commit.projectId, id);
    return result;
  };
  const commitRequest = (request: ProjectFolderWorkerRequest): ProjectHeadCommitRequest => {
    const value = request.payload;
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      (value as Record<string, unknown>).projectId !== request.projectId
    ) {
      throw new InvalidProjectHeadInputError('Invalid project identity');
    }
    const validated = value as ProjectHeadCommitRequest;
    assertValidProjectHeadCommitRequest(validated);
    return validated;
  };

  // Private worker operations are not an authorization boundary. A caller must
  // coordinate editor drafts and authenticate the actor before exposing them.
  const commandRequest = (request: ProjectFolderWorkerRequest, apply: boolean) => {
    const value = request.payload;
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      throw new InvalidProjectHeadInputError('Invalid command request');
    const data = value as Record<string, unknown>;
    const keys = apply
      ? ['projectId', 'expectedRevision', 'requestId', 'actor', 'command', 'bindingFence']
      : ['projectId', 'expectedRevision', 'requestId', 'actor', 'bindingFence'];
    const actor = data.actor;
    if (
      Object.keys(data).length !== keys.length ||
      !keys.every((key) => Object.hasOwn(data, key)) ||
      data.projectId !== request.projectId ||
      typeof data.bindingFence !== 'string' ||
      !COMMAND_BINDING_FENCE.test(data.bindingFence) ||
      typeof actor !== 'object' ||
      actor === null ||
      Array.isArray(actor) ||
      Object.keys(actor).length !== 2 ||
      !Object.hasOwn(actor, 'type') ||
      !Object.hasOwn(actor, 'id')
    )
      throw new InvalidProjectHeadInputError('Invalid command request');
    // History requests use the same metadata validation as the writer. The
    // placeholder is never applied and cannot be supplied by a history caller.
    const { bindingFence, ...commandData } = data;
    const envelope = {
      ...commandData,
      command: apply
        ? data.command
        : { type: 'timeline.renameTrack', payload: { compositionId: '_', trackId: '_' } },
    } as unknown as Parameters<typeof executeSqliteProjectCommand>[1];
    try {
      validateCommandEnvelope(envelope);
    } catch {
      throw new InvalidProjectHeadInputError('Invalid command request');
    }
    return { envelope, bindingFence: bindingFence as string };
  };

  const releaseProjectResources = async (projectId: string): Promise<boolean> => {
    void pairedOffers.get(projectId)?.();
    await proxyJobs.drainProject(projectId);
    const cleaned = await snapshots.releaseProject(projectId);
    const originalsCleaned = await savedOriginals.releaseAll(projectId);
    const recovered = await recovery.abortProject(projectId);
    const session = sessions.get(projectId);
    if (session !== undefined) {
      let headClosed = true;
      try {
        session.heads?.close();
      } catch {
        headClosed = false;
      }
      await session.handle.close();
      sessions.delete(projectId);
      if (!headClosed) throw new ProjectFolderServiceError('io');
    }
    return cleaned && originalsCleaned && recovered;
  };

  const dispatch = createProjectFolderWorkerDispatcher(
    {
      'prepared-color.inspect': async (request) => {
        const attempt = preparedColors.get(request.projectId);
        if (attempt === undefined) throw pairedEditUnavailable();
        try {
          activePreparedColor(attempt, 'inspecting');
          const session = sessions.get(request.projectId);
          if (session === undefined) throw pairedEditUnavailable();
          const captured = captureProjectFolderBinding(session.handle);
          if (!captured.ok) throw pairedEditUnavailable();
          const info = await inPairedSession(
            request.projectId,
            session,
            captured.value,
            false,
            (database, head, generation) => {
              activePreparedColor(attempt, 'inspecting');
              const receipt = readExactSqliteProjectCommandReceipt(
                database,
                preparedTrackColorCommand(attempt.plan),
              );
              if (receipt !== undefined) return { head, generation, receipt };
              if (head.revision !== attempt.plan.baseRevision)
                throw new StaleProjectHeadError(head.revision);
              try {
                compilePreparedTrackColor(head.bundle, attempt.plan.operation);
              } catch (error) {
                if (error instanceof PreparedTrackColorPreviewError)
                  throw new ProjectFolderServiceError(error.code);
                throw error;
              }
              return { head, generation, receipt: undefined };
            },
          );
          activePreparedColor(attempt, 'inspecting');
          if (info.receipt !== undefined) {
            cancelPreparedColor(request.projectId, attempt.attemptId);
            return {
              kind: 'already-applied',
              projectId: request.projectId,
              currentRevision: info.head.revision,
              receipt: info.receipt,
            };
          }
          attempt.session = session;
          attempt.binding = captured.value;
          attempt.bindingFence = commandBindingFence(
            request.projectId,
            session.handle.root,
            captured.value,
          );
          attempt.generation = info.generation;
          attempt.phase = 'ready';
          preparedColorReceipts.set(attempt.attemptId, attempt);
          return {
            kind: 'ready',
            projectId: request.projectId,
            baseRevision: attempt.plan.baseRevision,
            attemptId: attempt.attemptId,
          };
        } catch (error) {
          cancelPreparedColor(request.projectId, attempt.attemptId);
          throw error;
        }
      },
      'prepared-color.apply': async (request) => {
        const attempt = preparedColors.get(request.projectId);
        const attemptId = preparedColorId(request.payload);
        if (
          attempt === undefined ||
          attempt.attemptId !== attemptId ||
          !attempt.session ||
          !attempt.binding ||
          !attempt.bindingFence ||
          attempt.generation === undefined
        )
          throw pairedEditUnavailable();
        let startedWrite = false;
        try {
          activePreparedColor(attempt, 'submitted');
          let session = attempt.session;
          const binding = attempt.binding;
          const before = await inPairedSession(
            request.projectId,
            session,
            binding,
            false,
            (database, head, generation) => {
              activePreparedColor(attempt, 'submitted');
              if (generation !== attempt.generation) throw pairedEditUnavailable();
              const receipt = readExactSqliteProjectCommandReceipt(
                database,
                preparedTrackColorCommand(attempt.plan),
              );
              if (receipt !== undefined)
                return {
                  kind: 'already-applied' as const,
                  currentRevision: head.revision,
                  receipt,
                };
              if (head.revision !== attempt.plan.baseRevision)
                throw new StaleProjectHeadError(head.revision);
              return { kind: 'ready' as const };
            },
          );
          activePreparedColor(attempt, 'submitted');
          if (before.kind === 'already-applied') return { ...before, projectId: request.projectId };
          if (session.handle.mode !== 'write') {
            const upgraded = await getSession(request.projectId, true, attempt.bindingFence);
            if (upgraded === undefined || upgraded.handle.mode !== 'write' || !upgraded.heads)
              throw pairedEditUnavailable();
            // The old read-only handle has already been closed. Rebind only the
            // read-only receipt capability after verifying the same folder and
            // lifecycle, even when cancellation arrived during the upgrade.
            await inPairedSession(
              request.projectId,
              upgraded,
              binding,
              false,
              (_database, _head, generation) => {
                if (generation !== attempt.generation) throw pairedEditUnavailable();
              },
            );
            attempt.session = upgraded;
            activePreparedColor(attempt, 'submitted');
            session = upgraded;
          }
          const outcome = await inPairedSession(
            request.projectId,
            session,
            binding,
            true,
            (database, head, generation) => {
              activePreparedColor(attempt, 'submitted');
              if (generation !== attempt.generation || !session.heads)
                throw pairedEditUnavailable();
              const command = preparedTrackColorCommand(attempt.plan);
              const receipt = readExactSqliteProjectCommandReceipt(database, command);
              if (receipt !== undefined)
                return {
                  kind: 'already-applied' as const,
                  currentRevision: head.revision,
                  receipt,
                };
              if (head.revision !== attempt.plan.baseRevision)
                throw new StaleProjectHeadError(head.revision);
              activePreparedColor(attempt, 'submitted');
              startedWrite = true;
              const attribution: { disposition?: 'new' | 'replay' } = {};
              const applied = executeSqliteProjectCommand(session.heads, command, attribution);
              if (attribution.disposition === 'replay') {
                const current = session.heads.readHead(request.projectId);
                if (current === undefined) throw pairedEditUnavailable();
                return {
                  kind: 'already-applied' as const,
                  currentRevision: current.revision,
                  receipt: applied,
                };
              }
              if (attribution.disposition !== 'new')
                throw new ProjectFolderServiceError('outcome-unknown');
              attempt.attributedRevision = applied.resultingRevision;
              return {
                kind: 'applied' as const,
                currentRevision: applied.resultingRevision,
                receipt: applied,
              };
            },
          );
          activePreparedColor(attempt, 'submitted');
          return { ...outcome, projectId: request.projectId };
        } catch (error) {
          if (startedWrite) throw new ProjectFolderServiceError('outcome-unknown');
          throw error;
        } finally {
          cancelPreparedColor(request.projectId, attempt.attemptId, true);
        }
      },
      'prepared-color.cancel': async (request) => {
        if (preparedColorId(request.payload) === undefined)
          throw new InvalidProjectHeadInputError('Invalid prepared color ticket');
        return { kind: 'cancelled' };
      },
      'prepared-color.receipt': async (request) => {
        const attemptId = preparedColorId(request.payload);
        const attempt = attemptId === undefined ? undefined : preparedColorReceipts.get(attemptId);
        if (
          attempt === undefined ||
          attempt.projectId !== request.projectId ||
          attempt.phase !== 'submitted' ||
          attempt.receiptDeadline === undefined ||
          performance.now() >= attempt.receiptDeadline ||
          !attempt.session ||
          !attempt.binding ||
          attempt.generation === undefined
        )
          throw pairedEditUnavailable();
        return inPairedSession(
          request.projectId,
          attempt.session,
          attempt.binding,
          false,
          (database, head, generation) => {
            if (
              shuttingDown ||
              preparedColorReceipts.get(attempt.attemptId) !== attempt ||
              attempt.receiptDeadline === undefined ||
              performance.now() >= attempt.receiptDeadline ||
              generation !== attempt.generation
            )
              throw pairedEditUnavailable();
            const receipt = readExactSqliteProjectCommandReceipt(
              database,
              preparedTrackColorCommand(attempt.plan),
            );
            return receipt === undefined
              ? {
                  kind: 'receipt-missing',
                  projectId: request.projectId,
                  currentRevision: head.revision,
                }
              : {
                  kind: 'receipt-found',
                  projectId: request.projectId,
                  currentRevision: head.revision,
                  receipt,
                  attribution:
                    attempt.attributedRevision === receipt.resultingRevision
                      ? 'this-attempt'
                      : 'unattributed',
                };
          },
        );
      },
      'prepared-color.forget': async (request) => {
        if (preparedColorId(request.payload) === undefined)
          throw new InvalidProjectHeadInputError('Invalid prepared color receipt');
        return { kind: 'forgotten' };
      },
      'media.export.original': async (request) => {
        const original = parseSavedOriginalRequest(request.payload);
        if (original === undefined)
          throw new InvalidProjectHeadInputError('Invalid saved original request');
        let token: string | undefined;
        try {
          return await inSession(request, false, async (session, db) => {
            const result = await savedOriginals.prepare(session.handle, db, original, () =>
              currentExportBinding(session),
            );
            if (result.kind === 'opened') token = result.token;
            return result;
          });
        } catch (error) {
          if (token !== undefined) await savedOriginals.release(request.projectId, token);
          throw error;
        }
      },
      'media.export.original.access': async (request) => {
        const payload = request.payload as Record<string, unknown> | null;
        if (
          !payload ||
          typeof payload !== 'object' ||
          Array.isArray(payload) ||
          Object.keys(payload).length !== (Object.hasOwn(payload, 'offset') ? 2 : 1) ||
          !Object.hasOwn(payload, 'token') ||
          typeof payload.token !== 'string' ||
          !SAVED_ORIGINAL_TOKEN.test(payload.token) ||
          (Object.hasOwn(payload, 'offset') &&
            (typeof payload.offset !== 'number' ||
              !Number.isSafeInteger(payload.offset) ||
              payload.offset < 0))
        )
          throw new InvalidProjectHeadInputError('Invalid saved original access');
        const token = payload.token,
          offset = payload.offset as number | undefined;
        if (!savedOriginals.owns(request.projectId, token)) return { kind: 'unavailable' };
        try {
          return await inSession(request, false, (session, db) =>
            savedOriginals.access(request.projectId, token, offset, db, () =>
              currentExportBinding(session),
            ),
          );
        } catch (error) {
          await savedOriginals.release(request.projectId, token);
          throw error;
        }
      },
      'media.export.original.live': async (request) => {
        const payload = request.payload as Record<string, unknown> | null;
        if (
          !payload ||
          typeof payload !== 'object' ||
          Array.isArray(payload) ||
          Object.keys(payload).length !== 1 ||
          typeof payload.token !== 'string' ||
          !SAVED_ORIGINAL_TOKEN.test(payload.token)
        )
          throw new InvalidProjectHeadInputError('Invalid saved original live check');
        const token = payload.token;
        if (!savedOriginals.owns(request.projectId, token)) return { kind: 'unavailable' };
        return inSession(request, false, (session, db) =>
          savedOriginals.checkLive(request.projectId, token, db, () =>
            currentExportBinding(session),
          ),
        );
      },
      'media.export.original.release': async (request) => {
        const payload = request.payload as Record<string, unknown> | null;
        if (
          !payload ||
          typeof payload !== 'object' ||
          Array.isArray(payload) ||
          Object.keys(payload).length !== 1 ||
          !Object.hasOwn(payload, 'token') ||
          typeof payload.token !== 'string' ||
          !SAVED_ORIGINAL_TOKEN.test(payload.token)
        )
          throw new InvalidProjectHeadInputError('Invalid saved original release');
        return {
          kind: (await savedOriginals.release(request.projectId, payload.token))
            ? 'released'
            : 'pending',
        };
      },

      'media.proxy.start': async (request) => {
        const p = request.payload as Record<string, unknown> | null;
        if (
          !p ||
          typeof p !== 'object' ||
          Array.isArray(p) ||
          Object.keys(p).length !== 3 ||
          typeof p.assetId !== 'string' ||
          /[\\/]/u.test(p.assetId) ||
          !parseFolderPreviewRequest({ assetId: p.assetId, mode: 'read' }) ||
          typeof p.revision !== 'string' ||
          p.revision.length < 1 ||
          p.revision.length > 256 ||
          !Number.isSafeInteger(p.maxHeight) ||
          (p.maxHeight as number) < 2 ||
          (p.maxHeight as number) > 2160
        )
          throw new InvalidProjectHeadInputError('Invalid proxy job');
        if (shuttingDown) return { kind: 'closed' };
        const unavailable = proxyJobs.capacity(proxyPreparations.size);
        if (unavailable) return { kind: unavailable };
        const assetId = p.assetId,
          revision = p.revision,
          height = p.maxHeight as number;
        const preparation = inSession(request, false, async (session, database) => {
          const before = readSavedProjectLifecycleFromDatabase(database, request.projectId);
          if (
            before.kind !== 'found' ||
            before.state !== 'active' ||
            before.head.revision !== revision ||
            before.head.bundle.visual.assets[assetId]?.kind !== 'video'
          )
            return { kind: 'unavailable' };
          const original = await readFolderPreview(
            session.handle,
            database,
            { assetId, mode: 'read' },
            undefined,
            config.previewScratchRoot,
            previewCancellation.signal,
          );
          const after = readSavedProjectLifecycleFromDatabase(database, request.projectId);
          if (
            shuttingDown ||
            original.kind !== 'ready' ||
            after.kind !== 'found' ||
            after.state !== 'active' ||
            after.head.revision !== revision
          )
            return { kind: 'unavailable' };
          const started = proxyJobs.start(request.projectId, revision, (signal) =>
            proxyGenerator
              ? proxyGenerator(original.data, original.sha256, height, signal)
              : proxies.getOrCreate(original.data, original.sha256, height, signal),
          );
          if (started.kind === 'started') proxySources.set(started.jobId, original.sha256);
          return started;
        });
        proxyPreparations.add(preparation);
        try {
          return await preparation;
        } finally {
          proxyPreparations.delete(preparation);
        }
      },
      'media.proxy.status': async (request) => {
        const p = request.payload as Record<string, unknown> | null;
        if (
          !p ||
          typeof p !== 'object' ||
          Array.isArray(p) ||
          Object.keys(p).length !== 2 ||
          typeof p.jobId !== 'string' ||
          !/^[a-f0-9]{32}$/u.test(p.jobId) ||
          typeof p.revision !== 'string' ||
          p.revision.length < 1 ||
          p.revision.length > 256
        )
          throw new InvalidProjectHeadInputError('Invalid proxy status');
        const revision = p.revision,
          jobId = p.jobId;
        return inSession(request, false, (_session, database) => {
          const head = readSavedProjectLifecycleFromDatabase(database, request.projectId);
          if (head.kind !== 'found' || head.state !== 'active' || head.head.revision !== revision)
            return { kind: 'unavailable' };
          const status = proxyJobs.status(request.projectId, revision, jobId);
          return status.kind === 'ready'
            ? { ...status, sourceSha256: proxySources.get(jobId), mimeType: 'video/mp4' }
            : status;
        });
      },
      'media.proxy.cancel': async (request) => {
        const p = request.payload as Record<string, unknown> | null;
        if (
          !p ||
          typeof p !== 'object' ||
          Array.isArray(p) ||
          Object.keys(p).length !== 2 ||
          typeof p.jobId !== 'string' ||
          !/^[a-f0-9]{32}$/u.test(p.jobId) ||
          typeof p.revision !== 'string' ||
          p.revision.length < 1 ||
          p.revision.length > 256
        )
          throw new InvalidProjectHeadInputError('Invalid proxy cancellation');
        return proxyJobs.cancel(request.projectId, p.revision, p.jobId);
      },

      'media.proxy.dispose': async (request) => {
        const p = request.payload as Record<string, unknown> | null;
        if (
          !p ||
          typeof p !== 'object' ||
          Array.isArray(p) ||
          Object.keys(p).length !== 2 ||
          typeof p.jobId !== 'string' ||
          !/^[a-f0-9]{32}$/u.test(p.jobId) ||
          typeof p.revision !== 'string' ||
          p.revision.length < 1 ||
          p.revision.length > 256
        )
          throw new InvalidProjectHeadInputError('Invalid proxy disposal');
        const result = await proxyJobs.dispose(request.projectId, p.revision, p.jobId);
        if (result.kind === 'released') proxySources.delete(p.jobId);
        return result;
      },

      'media.proxy.release': async (request) => {
        const p = request.payload as Record<string, unknown> | null;
        if (
          !p ||
          typeof p !== 'object' ||
          Array.isArray(p) ||
          Object.keys(p).length !== 2 ||
          typeof p.jobId !== 'string' ||
          !/^[a-f0-9]{32}$/u.test(p.jobId) ||
          typeof p.revision !== 'string' ||
          p.revision.length < 1 ||
          p.revision.length > 256
        )
          throw new InvalidProjectHeadInputError('Invalid proxy release');
        const result = proxyJobs.release(request.projectId, p.revision, p.jobId);
        if (result.kind === 'released') proxySources.delete(p.jobId);
        return result;
      },

      'media.proxy': (request) => {
        const p = request.payload as Record<string, unknown> | null;
        if (
          !p ||
          typeof p !== 'object' ||
          Array.isArray(p) ||
          Object.keys(p).length !== 2 ||
          typeof p.assetId !== 'string' ||
          !parseFolderPreviewRequest({ assetId: p.assetId, mode: 'read' }) ||
          !Number.isSafeInteger(p.maxHeight) ||
          (p.maxHeight as number) < 2 ||
          (p.maxHeight as number) > 2160
        )
          throw new InvalidProjectHeadInputError('Invalid proxy request');
        const assetId = p.assetId,
          maxHeight = p.maxHeight as number;
        return inSession(request, false, async (session, database) => {
          const before = readSavedProjectLifecycleFromDatabase(database, request.projectId);
          if (
            before.kind !== 'found' ||
            before.state !== 'active' ||
            before.head.bundle.visual.assets[assetId]?.kind !== 'video'
          )
            return { kind: 'unavailable' };
          const original = await readFolderPreview(
            session.handle,
            database,
            { assetId, mode: 'read' },
            undefined,
            config.previewScratchRoot,
            previewCancellation.signal,
          );
          if (original.kind !== 'ready') return { kind: 'unavailable' };
          const data = await proxies.getOrCreate(
            original.data,
            original.sha256,
            maxHeight,
            previewCancellation.signal,
          );
          const after = readSavedProjectLifecycleFromDatabase(database, request.projectId);
          if (
            previewCancellation.signal.aborted ||
            after.kind !== 'found' ||
            after.state !== 'active' ||
            after.head.revision !== before.head.revision
          )
            return { kind: 'unavailable' };
          return { kind: 'ready', sourceSha256: original.sha256, mimeType: 'video/mp4', data };
        });
      },

      'head.read': (request) =>
        inSession(request, false, (_session, database) =>
          readSavedProjectHeadFromDatabase(database, request.projectId),
        ),
      'font.read': (request) => {
        const p = request.payload as { fontId?: unknown } | null;
        if (
          !p ||
          typeof p !== 'object' ||
          Array.isArray(p) ||
          Object.keys(p).length !== 1 ||
          typeof p.fontId !== 'string' ||
          p.fontId.length < 1 ||
          p.fontId.length > 1024 ||
          p.fontId.includes('\0')
        )
          throw new InvalidProjectHeadInputError('Invalid folder font request');
        const fontId = p.fontId;
        return inSession(request, false, (session, db) =>
          readFolderFont(session.handle, db, fontId, config.previewScratchRoot),
        );
      },
      'media.preview': async (request) => {
        const preview = parseFolderPreviewRequest(request.payload);
        if (preview === undefined) throw new InvalidProjectHeadInputError('Invalid folder preview');
        let token: string | undefined;
        try {
          return await inSession(request, false, async (session, database) => {
            const result = await readFolderPreview(
              session.handle,
              database,
              preview,
              snapshots,
              config.previewScratchRoot,
              previewCancellation.signal,
            );
            if (result.kind === 'stream') token = result.token;
            return result;
          });
        } catch (error) {
          if (token !== undefined) await snapshots.release(request.projectId, token);
          throw error;
        }
      },
      'media.preview.access': (request) => {
        const payload = request.payload as { token?: unknown } | null;
        if (
          !payload ||
          typeof payload !== 'object' ||
          Array.isArray(payload) ||
          Object.keys(payload).length !== 1 ||
          typeof payload.token !== 'string' ||
          !FOLDER_PREVIEW_TOKEN.test(payload.token)
        )
          throw new InvalidProjectHeadInputError('Invalid preview token');
        const token = payload.token;
        if (snapshots.lookup(request.projectId, token) === undefined)
          return Promise.resolve({ kind: 'unavailable' });
        return inSession(request, false, (_session, database) => {
          const snapshot = snapshots.lookup(request.projectId, token);
          const state = readSavedProjectLifecycleFromDatabase(database, request.projectId);
          if (snapshot === undefined || state.kind !== 'found' || state.state !== 'active')
            return { kind: 'unavailable' };
          const assets = state.head.bundle.visual.assets;
          const asset = Object.hasOwn(assets, snapshot.assetId)
            ? assets[snapshot.assetId]
            : undefined;
          if (asset === undefined) {
            // A previously verified owned draft may be absent from the saved head
            // until save, or after undo. It never grants a different asset identity.
            if (
              !snapshot.verifiedDraft ||
              !/^(?:folder-replacement-[a-f0-9]{16}|folder-import-[a-f0-9]{32})$/u.test(
                snapshot.assetId,
              )
            )
              return { kind: 'unavailable' };
          } else {
            if (
              asset.id !== snapshot.assetId ||
              asset.sha256 !== snapshot.sha256 ||
              asset.bytes !== snapshot.bytes ||
              asset.originalIdentity?.state === 'unresolved-import' ||
              asset.kind !== snapshot.assetKind ||
              !['audio', 'video', 'image'].includes(asset.kind)
            )
              return { kind: 'unavailable' };
            const mime = asset.descriptor?.mimeType;
            const currentMime =
              typeof mime === 'string' &&
              /^[a-z]+\/[a-z0-9.+-]+$/iu.test(mime) &&
              mime.toLowerCase().startsWith(asset.kind + '/')
                ? mime
                : 'application/octet-stream';
            if (currentMime !== snapshot.mimeType) return { kind: 'unavailable' };
          }
          return {
            kind: 'stream-access',
            token,
            path: snapshot.path,
            sha256: snapshot.sha256,
            bytes: snapshot.bytes,
            mimeType: snapshot.mimeType,
          };
        });
      },
      'media.preview.release': async (request) => {
        const payload = request.payload as { token?: unknown } | null;
        if (
          !payload ||
          typeof payload !== 'object' ||
          Array.isArray(payload) ||
          Object.keys(payload).length !== 1 ||
          typeof payload.token !== 'string' ||
          !FOLDER_PREVIEW_TOKEN.test(payload.token)
        )
          throw new InvalidProjectHeadInputError('Invalid preview token');
        return {
          kind: (await snapshots.release(request.projectId, payload.token))
            ? 'released'
            : 'pending',
        };
      },
      'media.import.inspect': (request) => {
        const p = request.payload;
        if (typeof p !== 'object' || p === null || Array.isArray(p) || Object.keys(p).length !== 0)
          throw new InvalidProjectHeadInputError('Invalid folder import inspection');
        return inSession(request, false, (_session, db) => {
          const state = readSavedProjectLifecycleFromDatabase(db, request.projectId);
          return state.kind === 'found' && state.state === 'active'
            ? { kind: 'ready', revision: state.head.revision }
            : { kind: 'unavailable' };
        });
      },
      'media.recovery': (request) => {
        const input = request.payload as { action?: unknown; assetId?: unknown } | null;
        if (
          input?.action === 'discard-stock' &&
          typeof input.assetId === 'string' &&
          STOCK_FOLDER_ID.test(input.assetId)
        ) {
          return recovery
            .discardStock(request.projectId, input.assetId)
            .then((clean) =>
              clean ? { kind: 'discarded' } : { kind: 'unavailable', cleanupWarning: true },
            );
        }
        const payload = parseFolderRecoveryRequest(request.payload);
        if (payload === undefined)
          throw new InvalidProjectHeadInputError('Invalid folder recovery request');
        if (payload.action === 'append') return recovery.append(request.projectId, payload);
        if (payload.action === 'abort') return recovery.abort(request.projectId, payload.token);
        if (
          payload.action === 'begin' ||
          payload.action === 'begin-replacement' ||
          payload.action === 'begin-import' ||
          payload.action === 'begin-font-import'
        )
          return inSession(request, false, (session, db) =>
            recovery.begin(session.handle, db, payload),
          );
        return inSession(request, true, (session, db) =>
          recovery.finish(session.handle, db, payload.token),
        );
      },
      'media.restore-original': (request) => {
        const restore = parseFolderRestoreRequest(request.payload);
        if (restore === undefined) throw new InvalidProjectHeadInputError('Invalid folder restore');
        return inSession(request, true, (session, database) =>
          restoreFolderOriginal(session.handle, database, restore),
        );
      },
      'media.import-local-file': async (request) => {
        const p = request.payload as Record<string, unknown> | null;
        if (
          typeof p !== 'object' ||
          p === null ||
          Array.isArray(p) ||
          typeof p['filePath'] !== 'string' ||
          p['filePath'].trim().length === 0 ||
          p['filePath'].includes('\0') ||
          typeof p['assetId'] !== 'string' ||
          !/^folder-import-[a-f0-9]{32}$/u.test(p['assetId']) ||
          typeof p['expectedRevision'] !== 'string' ||
          p['expectedRevision'].length === 0 ||
          p['expectedRevision'].length > 256 ||
          (p['mediaKind'] !== 'audio' &&
            p['mediaKind'] !== 'video' &&
            p['mediaKind'] !== 'image') ||
          typeof p['displayName'] !== 'string' ||
          p['displayName'].length === 0 ||
          p['displayName'].length > 255 ||
          p['displayName'].includes('\0') ||
          /[\\/]/u.test(p['displayName']) ||
          typeof p['mimeType'] !== 'string' ||
          !/^(audio|video|image)\/[a-z0-9.+-]+$/u.test(p['mimeType']) ||
          !p['mimeType'].startsWith(`${String(p['mediaKind'])}/`) ||
          p['mimeType'].length > 255
        ) {
          throw new InvalidProjectHeadInputError('Invalid local file import request');
        }
        const rawFilePath = p['filePath'].trim();
        if (!isAbsolute(rawFilePath)) {
          throw new InvalidProjectHeadInputError('Local file import requires an absolute path');
        }
        const resolvedPath = resolve(rawFilePath);
        const rawStat = await lstat(resolvedPath);
        if (rawStat.isSymbolicLink() || !rawStat.isFile()) {
          throw new InvalidProjectHeadInputError(
            'Local file import rejects symlinks and non-regular files',
          );
        }
        if (rawStat.size < 1 || rawStat.size > MAX_FOLDER_ORIGINAL_BYTES) {
          throw new InvalidProjectHeadInputError(
            'Local file size is empty or exceeds project folder limit',
          );
        }
        const canonicalPath = await realpath(resolvedPath);
        const mediaKind = p['mediaKind'] as 'audio' | 'video' | 'image';
        const assetId = p['assetId'];
        const expectedRevision = p['expectedRevision'];
        const displayName = p['displayName'];
        const mimeType = p['mimeType'];
        return inSession(request, true, async (session, database) => {
          const state = readSavedProjectLifecycleFromDatabase(database, request.projectId);
          if (state.kind !== 'found' || state.state !== 'active') {
            return { kind: 'unavailable' };
          }
          if (state.head.revision !== expectedRevision) {
            return { kind: 'stale', currentRevision: state.head.revision };
          }
          const imported = await importProjectFolderAsset(session.handle, {
            id: assetId,
            kind: mediaKind,
            displayName,
            path: canonicalPath,
            mimeType,
          });
          if (!imported.ok) {
            return { kind: 'unavailable' };
          }
          return {
            kind: 'imported',
            assetId: imported.value.id,
            sha256: imported.value.sha256,
            bytes: imported.value.bytes,
            stagedPath: join(session.handle.root, 'assets', `${imported.value.sha256}.bin`),
          };
        });
      },
      'media.import-replacement': (request) => {
        const replacement = parseFolderReplacementRequest(request.payload);
        if (replacement === undefined)
          throw new InvalidProjectHeadInputError('Invalid folder replacement');
        return inSession(request, true, (session, database) =>
          importFolderReplacement(session.handle, database, replacement),
        );
      },
      'joy-code.project-session': (request) => {
        const input = request.payload as {
          action?: unknown;
          request?: { projectId?: unknown };
        } | null;
        if (
          typeof input?.action !== 'string' ||
          !Object.hasOwn(joyCodeProjectSessionHandlers, input.action) ||
          input.request?.projectId !== request.projectId
        )
          throw new ProjectFolderServiceError('invalid-input');
        const action = input.action as JoyCodeProjectSessionAction;
        return inSession(request, true, (_session, database) => {
          const state = readSavedProjectLifecycleFromDatabase(database, request.projectId);
          if (state.kind !== 'found') return joyCodeProjectSessionUnavailable();
          return joyCodeProjectSessionHandlers[action](
            new SqliteJoyCodeSessionStore(database),
            input.request,
          );
        });
      },
      'head.inspect': (request) =>
        inSession(request, false, (_session, database) => {
          const state = readSavedProjectLifecycleFromDatabase(database, request.projectId);
          return state.kind === 'found'
            ? { kind: 'found', revision: state.head.revision }
            : { kind: state.kind };
        }),
      'head.commit': (request) => {
        const commit = commitRequest(request);
        return inSession(request, true, (session) => commitHead(session, commit, false));
      },
      'head.commit-with-undo': (request) => {
        const commit = commitRequest(request);
        const admission = (commit as ProjectHeadCommitRequest & { approvalAdmission?: unknown })
          .approvalAdmission;
        if (
          admission !== undefined &&
          (!(admission instanceof Int32Array) ||
            !(admission.buffer instanceof SharedArrayBuffer) ||
            admission.length !== 1)
        ) {
          throw new InvalidProjectHeadInputError('Invalid approved commit admission');
        }
        return inSession(request, true, (session) => commitHead(session, commit, true, admission));
      },
      // Only the trusted parent can use this private bridge. A caller must retain
      // this fence alongside the request; replacing it is not an exact retry.
      'command.binding': (request) => {
        const payload = request.payload;
        if (
          typeof payload !== 'object' ||
          payload === null ||
          Array.isArray(payload) ||
          Object.keys(payload).length !== 0
        )
          throw new InvalidProjectHeadInputError('Invalid command binding request');
        return inCommandSession(request, false, undefined, (_session, bindingFence) => ({
          bindingFence,
        }));
      },
      'command.apply': (request) => {
        const { envelope, bindingFence } = commandRequest(request, true);
        return inCommandSession(request, true, bindingFence, (session) =>
          executeSqliteProjectCommand(session.heads!, envelope),
        );
      },
      'command.undo': (request) => {
        const { envelope, bindingFence } = commandRequest(request, false);
        return inCommandSession(request, true, bindingFence, (session) =>
          undoSqliteProjectCommand(session.heads!, envelope),
        );
      },
      'command.redo': (request) => {
        const { envelope, bindingFence } = commandRequest(request, false);
        return inCommandSession(request, true, bindingFence, (session) =>
          redoSqliteProjectCommand(session.heads!, envelope),
        );
      },
      'head.receipt': (request) => {
        const commit = commitRequest(request);
        return inSession(request, false, (_session, database) =>
          readProjectHeadRequestFromDatabase(database, commit),
        );
      },
      'head.retire': (request) => {
        const commit = commitRequest(request);
        return inSession(request, true, (session) => session.heads!.retireApproved(commit));
      },
      'head.purge': async (request) => {
        const value = request.payload;
        if (typeof value !== 'object' || value === null || Array.isArray(value))
          throw new InvalidProjectHeadInputError('Invalid purge');
        const data = value as Record<string, unknown>;
        if (
          Object.keys(data).some(
            (key) => key !== 'expectedRevision' && key !== 'expectedLifecycleGeneration',
          ) ||
          (data.expectedRevision !== null && typeof data.expectedRevision !== 'string') ||
          (data.expectedLifecycleGeneration !== undefined &&
            (!Number.isSafeInteger(data.expectedLifecycleGeneration) ||
              (data.expectedLifecycleGeneration as number) < 0))
        )
          throw new InvalidProjectHeadInputError('Invalid purge');
        // A database-head purge is not whole-folder permanent deletion. Keep
        // all owned media, history and recovery records intact until a reviewed
        // folder lifecycle operation is available. Do not open a writable folder.
        const disposition = catalog.projectDisposition(request.projectId);
        if (disposition.kind === 'pending') throw new ProjectFolderServiceError('recovery');
        if (disposition.kind === 'bound' || disposition.kind === 'trashed') {
          throw new ProjectFolderServiceError('folder-purge-unsupported');
        }
        if (sessions.has(request.projectId)) throw new ProjectFolderServiceError('changed');
        return { kind: 'unbound' };
      },
      'lifecycle.read': (request) =>
        inSession(request, false, (_session, database) => {
          const state = readSavedProjectLifecycleFromDatabase(database, request.projectId);
          if (state.kind !== 'found') return state;
          const { head, ...rest } = state;
          return { ...rest, headRevision: head.revision };
        }),
      'lifecycle.transition': (request) =>
        inSession(request, true, (session) => {
          const value = request.payload;
          if (
            typeof value !== 'object' ||
            value === null ||
            Array.isArray(value) ||
            (value as Record<string, unknown>).projectId !== request.projectId
          )
            throw new Error('Invalid identity');
          void pairedOffers.get(request.projectId)?.();
          pairedPlans.delete(session);
          return session.heads!.transitionProjectLifecycle(
            value as Parameters<SqliteProjectHeadStore['transitionProjectLifecycle']>[0],
          );
        }),
      'document.read': (request) =>
        inSession(request, false, (_session, database) => {
          const value = request.payload;
          if (typeof value !== 'object' || value === null || Array.isArray(value))
            throw new Error('Invalid document request');
          const revisionId = (value as Record<string, unknown>).revisionId;
          if (revisionId !== undefined && typeof revisionId !== 'string')
            throw new Error('Invalid revision');
          const table = database
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_documents'",
            )
            .get();
          return table === undefined
            ? undefined
            : new SqliteProjectDocumentStore(database, () => new Date().toISOString()).get(
                request.projectId,
                revisionId,
              );
        }),
      'document.write': (request) =>
        inSession(request, true, (_session, database) => {
          const value = request.payload;
          if (typeof value !== 'object' || value === null || Array.isArray(value))
            throw new Error('Invalid document request');
          const data = value as Record<string, unknown>;
          if (
            data.projectId !== request.projectId ||
            typeof data.baseRevisionId !== 'string' ||
            typeof data.revisionId !== 'string' ||
            typeof data.document !== 'object' ||
            data.document === null ||
            Array.isArray(data.document)
          )
            throw new Error('Invalid document request');
          return new SqliteProjectDocumentStore(database, () => new Date().toISOString()).put(
            value as ProjectDocumentWrite,
          );
        }),
      shutdown: async () => {
        shuttingDown = true;
        for (const revoke of pairedOffers.values()) void revoke();
        previewCancellation.abort();
        await Promise.allSettled([...proxyPreparations]);
        await proxyJobs.shutdown();
        const cleaned = await snapshots.releaseAll();
        const originalsCleaned = await savedOriginals.releaseAll();
        const recovered = await recovery.abortAll();
        await closeProjectFolderSessions(sessions, () => catalog.close());
        if (!cleaned || !originalsCleaned || !recovered) throw new ProjectFolderServiceError('io');
        return { kind: 'closed' };
      },
      close: async (request) => {
        const released = await releaseProjectResources(request.projectId);
        if (!released) throw new ProjectFolderServiceError('io');
        return { kind: 'closed' };
      },
      'paired-edit.offer': offerPairedEdit,
      'paired-edit.revoke': async (request) => {
        revokePairedEdit(request);
        return { kind: 'revoked' };
      },
      duplicate: async (request) => {
        const duplicate = parseFolderDuplicateRequest(request.payload);
        if (!duplicate || duplicate.sourceProjectId !== request.projectId)
          throw new InvalidProjectHeadInputError('Invalid folder duplicate request');
        return duplicateSavedFolder(
          {
            catalog,
            catalogPath: config.catalogPath,
            projectsRoot: config.projectsRoot,
            scratchRoot: config.previewScratchRoot,
            openBound: async (projectId) => (await getSession(projectId, false))?.handle,
          },
          duplicate,
        );
      },
      'folder.register-selected': async (request) => {
        const payload = request.payload as { folder?: unknown } | null;
        if (
          request.projectId !== 'worker-control' ||
          typeof payload?.folder !== 'string' ||
          !isAbsolute(payload.folder) ||
          Object.keys(payload).length !== 1
        )
          throw new InvalidProjectHeadInputError('Invalid selected project folder');
        const selectedRoot = resolve(payload.folder);
        const ownedSession = [...sessions.values()].find(
          ({ handle }) => handle.mode === 'write' && handle.root === selectedRoot,
        );
        if (ownedSession !== undefined) {
          const { handle } = ownedSession;
          const { projectId } = handle;
          const validateOwnedSelection = async () => {
            if (shuttingDown || sessions.get(projectId) !== ownedSession)
              return { kind: 'error', code: 'busy' };
            const tree = assertCanonicalSubtreeSafe(selectedRoot);
            if (!tree.ok) return { kind: 'error', code: tree.code };
            const checked = await withProjectFolderOperation(handle, projectId, false, (db) => {
              const known = catalog.projectDisposition(projectId);
              if (
                known.kind !== 'bound' ||
                known.record.root !== selectedRoot ||
                known.record.binding === undefined
              )
                return { kind: 'error', code: 'changed' };
              const captured = captureProjectFolderBinding(handle);
              if (!captured.ok) return { kind: 'error', code: captured.code };
              if (!sameProjectFolderBinding(known.record.binding, captured.value))
                return { kind: 'error', code: 'changed' };
              const lifecycle = readSavedProjectLifecycleFromDatabase(db, projectId);
              return lifecycle.kind === 'found' && lifecycle.state === 'active'
                ? { kind: 'opened', projectId }
                : { kind: 'error', code: 'unavailable' };
            });
            return checked.ok ? checked.value : { kind: 'error', code: checked.code };
          };
          // The picker normally arrives on the worker-control queue. Reuse an
          // open writer only in its project queue, alongside saves and closes.
          return projectId === request.projectId
            ? validateOwnedSelection()
            : enqueue(projectId, validateOwnedSelection);
        }
        const opened = await openProjectFolderDiscover(payload.folder, 'read-only');
        if (!opened.ok) return { kind: 'error', code: opened.code };
        try {
          const handle = opened.value;
          const { projectId, root } = handle;
          const tree = assertCanonicalSubtreeSafe(root);
          if (!tree.ok) return { kind: 'error', code: tree.code };
          const lifecycle = await withProjectFolderOperation(handle, projectId, false, (db) =>
            readSavedProjectLifecycleFromDatabase(db, projectId),
          );
          if (!lifecycle.ok) return { kind: 'error', code: lifecycle.code };
          if (lifecycle.value.kind !== 'found' || lifecycle.value.state !== 'active')
            return { kind: 'error', code: 'unavailable' };
          const binding = captureProjectFolderBinding(handle);
          if (!binding.ok) return { kind: 'error', code: binding.code };
          const known = catalog.projectDisposition(projectId);
          if (
            known.kind === 'bound' &&
            sameCanonicalRealPath(known.record.root, root) &&
            known.record.binding !== undefined &&
            sameProjectFolderBinding(known.record.binding, binding.value)
          )
            return { kind: 'opened', projectId };
          const registration = catalog.register({ projectId, root, binding: binding.value });
          return registration.kind === 'conflict'
            ? { kind: 'error', code: 'conflict' }
            : { kind: 'opened', projectId };
        } finally {
          await opened.value.close();
        }
      },
      create: async (request) => {
        const payload = request.payload;
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload))
          throw new Error('Invalid create request');
        const value = payload as Record<string, unknown>;
        if (
          Object.keys(value).length !== (Object.hasOwn(value, 'location') ? 3 : 2) ||
          !Object.hasOwn(value, 'title') ||
          !Object.hasOwn(value, 'commit') ||
          typeof value.title !== 'string' ||
          value.title.trim() !== value.title ||
          value.title.length === 0 ||
          value.title.length > 255 ||
          [...value.title].some((character) => character.charCodeAt(0) < 32) ||
          typeof value.commit !== 'object' ||
          value.commit === null ||
          Array.isArray(value.commit) ||
          (value.commit as Record<string, unknown>).projectId !== request.projectId
        )
          throw new InvalidProjectHeadInputError('Invalid create request');
        const commit = commitRequest({ ...request, payload: value.commit });
        if (
          commit.expectedRevision !== null ||
          commit.bundle.timeline.id !== request.projectId ||
          commit.bundle.visual.id !== request.projectId ||
          commit.bundle.visual.title !== value.title ||
          commit.bundle.lookInstances.id !== request.projectId
        )
          throw new InvalidProjectHeadInputError('Invalid project binding');
        let projectsRoot = config.projectsRoot;
        let parentIdentity: string | undefined;
        if (Object.hasOwn(value, 'location')) {
          const location = value.location as { root?: unknown; parentIdentity?: unknown } | null;
          if (typeof location !== 'object' || location === null || Array.isArray(location))
            throw new InvalidProjectHeadInputError('Invalid selected project location');
          const intent = catalog.readCreateIntent(request.projectId);
          if (Object.keys(location).length === 0) {
            if (intent === undefined) return { kind: 'location-unavailable' };
            // Only a durable intent for a location-authorized request can recover a pin.
            if (intent.parentIdentity === undefined) throw new ProjectFolderServiceError('changed');
            projectsRoot = dirname(intent.root);
            parentIdentity = intent.parentIdentity;
          } else {
            if (
              Object.keys(location).length !== 2 ||
              typeof location.root !== 'string' ||
              !isAbsolute(location.root) ||
              typeof location.parentIdentity !== 'string' ||
              !/^\d+:\d+:\d+$/u.test(location.parentIdentity)
            )
              throw new InvalidProjectHeadInputError('Invalid selected project location');
            projectsRoot = resolve(location.root);
            parentIdentity = location.parentIdentity;
          }
          if (projectDirectoryIdentity(projectsRoot) !== parentIdentity) {
            if (intent === undefined) return { kind: 'location-unavailable' };
            throw new ProjectFolderServiceError('changed');
          }
        }
        let root = resolve(projectsRoot);
        try {
          const parent = dirname(root);
          const canonicalParent = resolveNonSymlinkRealPath(parent);
          root =
            parent === root
              ? canonicalParent
              : join(canonicalParent, root.slice(parent.length).replace(/^[\\/]+/u, ''));
        } catch {
          throw new ProjectFolderServiceError('unsafe-path');
        }
        if (!Object.hasOwn(value, 'location')) {
          try {
            await mkdir(root);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          }
        }
        const rootInfo = await lstat(root);
        if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink())
          throw new ProjectFolderServiceError('unsafe-path');
        try {
          root = resolveNonSymlinkRealPath(root);
        } catch {
          throw new ProjectFolderServiceError('unsafe-path');
        }
        const result = await createFolderProject({
          catalogPath: config.catalogPath,
          projectsRoot: root,
          ...(parentIdentity === undefined ? {} : { parentIdentity }),
          title: value.title,
          commit,
        });
        const cleanup = result.cleanupWarning === true ? { cleanupWarning: true } : {};
        if (!result.ok)
          return {
            kind: 'error',
            code: result.code,
            message: result.message,
            ...(result.recovery === undefined ? {} : { recovery: result.recovery }),
            ...cleanup,
          };
        return { kind: 'created', ...result.value, ...cleanup };
      },
      'folder.trash': async (request) => {
        const payload = (request.payload ?? {}) as Record<string, unknown>;
        if (
          typeof payload !== 'object' ||
          payload === null ||
          Array.isArray(payload) ||
          (payload.reason !== undefined && typeof payload.reason !== 'string')
        ) {
          throw new InvalidProjectHeadInputError('Invalid trash request');
        }
        const disposition = catalog.projectDisposition(request.projectId);
        if (disposition.kind === 'pending') throw new ProjectFolderServiceError('recovery');
        if (disposition.kind !== 'bound') return { kind: 'unbound' };
        const released = await releaseProjectResources(request.projectId);
        if (!released) throw new ProjectFolderServiceError('io');
        const res = await softTrashProjectFolder({
          projectsRoot: dirname(disposition.record.root),
          projectFolder: disposition.record.root,
          catalogPath: config.catalogPath,
          ...(typeof payload.reason === 'string' ? { reason: payload.reason } : {}),
        });
        if (!res.ok) throw new ProjectFolderServiceError(res.code);
        return { kind: 'bound', value: res.value };
      },
      'folder.restore': async (request) => {
        const payload = (request.payload ?? {}) as Record<string, unknown>;
        if (
          typeof payload !== 'object' ||
          payload === null ||
          Array.isArray(payload) ||
          typeof payload.trashId !== 'string' ||
          (payload.onCollision !== undefined &&
            payload.onCollision !== 'refuse' &&
            payload.onCollision !== 'rename')
        ) {
          throw new InvalidProjectHeadInputError('Invalid trash restore request');
        }
        const trash = catalog.getTrash(payload.trashId);
        const res = await restoreTrashedProjectFolder({
          projectsRoot: trash === undefined ? config.projectsRoot : dirname(trash.originalRoot),
          trashId: payload.trashId,
          catalogPath: config.catalogPath,
          ...(request.projectId !== 'worker-control'
            ? { expectedProjectId: request.projectId }
            : {}),
          ...(payload.onCollision !== undefined ? { onCollision: payload.onCollision } : {}),
        });
        if (!res.ok) throw new ProjectFolderServiceError(res.code);
        return { kind: 'bound', value: res.value };
      },
      'folder.delete-permanently': async (request) => {
        const payload = (request.payload ?? {}) as Record<string, unknown>;
        if (
          typeof payload !== 'object' ||
          payload === null ||
          Array.isArray(payload) ||
          typeof payload.trashId !== 'string' ||
          (payload.expectedProjectId !== undefined &&
            typeof payload.expectedProjectId !== 'string') ||
          (payload.expectedManifestSha256 !== undefined &&
            typeof payload.expectedManifestSha256 !== 'string')
        ) {
          throw new InvalidProjectHeadInputError('Invalid permanent delete request');
        }
        const trash = catalog.getTrash(payload.trashId);
        const projectsRoot =
          trash === undefined ? config.projectsRoot : dirname(trash.originalRoot);
        const res = permanentlyDeleteTrashedProjectFolder({
          projectsRoot,
          targetPath: join(resolve(projectsRoot), '.joy-trash', payload.trashId),
          trashId: payload.trashId,
          catalogPath: config.catalogPath,
          ...(typeof payload.expectedProjectId === 'string'
            ? { expectedProjectId: payload.expectedProjectId }
            : {}),
          ...(typeof payload.expectedManifestSha256 === 'string'
            ? { expectedManifestSha256: payload.expectedManifestSha256 }
            : {}),
        });
        if (!res.ok) throw new ProjectFolderServiceError(res.code);
        return { kind: 'bound', value: res.value };
      },
      'library.rebuild-index': async () => {
        for (const [id, session] of sessions) {
          session.heads?.close();
          await session.handle.close();
          sessions.delete(id);
        }
        catalog.close();
        try {
          const res = await rebuildProjectLibraryIndex({
            projectsRoot: config.projectsRoot,
            catalogPath: config.catalogPath,
          });
          if (!res.ok) throw new ProjectFolderServiceError(res.code);
          return res.value;
        } finally {
          catalog = new SqliteProjectFolderCatalog(config.catalogPath);
        }
      },
      'media.relink-fingerprint': async (request) => {
        const payload = (request.payload ?? {}) as Record<string, unknown>;
        if (
          typeof payload !== 'object' ||
          payload === null ||
          Array.isArray(payload) ||
          (payload.assetId !== undefined && typeof payload.assetId !== 'string') ||
          (payload.searchDirectories !== undefined &&
            (!Array.isArray(payload.searchDirectories) ||
              !payload.searchDirectories.every((d) => typeof d === 'string'))) ||
          (payload.candidateFiles !== undefined &&
            (!Array.isArray(payload.candidateFiles) ||
              !payload.candidateFiles.every((f) => typeof f === 'string'))) ||
          (payload.expectedRevision !== undefined && typeof payload.expectedRevision !== 'string')
        ) {
          throw new InvalidProjectHeadInputError('Invalid relink fingerprint request');
        }
        const disposition = catalog.projectDisposition(request.projectId);
        if (disposition.kind === 'pending') throw new ProjectFolderServiceError('recovery');
        if (disposition.kind !== 'bound') return { kind: 'unbound' };
        const existing = sessions.get(request.projectId);
        if (existing !== undefined) {
          existing.heads?.close();
          await existing.handle.close();
          sessions.delete(request.projectId);
        }
        const res = await relinkMissingMediaByFingerprint({
          projectFolder: disposition.record.root,
          ...(typeof payload.assetId === 'string' ? { assetId: payload.assetId } : {}),
          ...(Array.isArray(payload.searchDirectories)
            ? { searchDirectories: payload.searchDirectories as string[] }
            : {}),
          ...(Array.isArray(payload.candidateFiles)
            ? { candidateFiles: payload.candidateFiles as string[] }
            : {}),
          ...(typeof payload.expectedRevision === 'string'
            ? { expectedRevision: payload.expectedRevision }
            : {}),
          ...(config.previewScratchRoot !== undefined
            ? { scratchRoot: config.previewScratchRoot }
            : {}),
        });
        if (!res.ok) throw new ProjectFolderServiceError(res.code);
        return { kind: 'bound', value: res.value };
      },
      'versions.create': async (request) => {
        const payload = (request.payload ?? {}) as Record<string, unknown>;
        if (
          typeof payload !== 'object' ||
          payload === null ||
          Array.isArray(payload) ||
          typeof payload.label !== 'string' ||
          (payload.pinned !== undefined && typeof payload.pinned !== 'boolean') ||
          (payload.maxVersions !== undefined && typeof payload.maxVersions !== 'number') ||
          (payload.expectedRevision !== undefined && typeof payload.expectedRevision !== 'string')
        ) {
          throw new InvalidProjectHeadInputError('Invalid saved version request');
        }
        const disposition = catalog.projectDisposition(request.projectId);
        if (disposition.kind === 'pending') throw new ProjectFolderServiceError('recovery');
        if (disposition.kind !== 'bound') return { kind: 'unbound' };
        const existing = sessions.get(request.projectId);
        if (existing !== undefined) {
          existing.heads?.close();
          await existing.handle.close();
          sessions.delete(request.projectId);
        }
        const res = await createSavedVersion({
          projectFolder: disposition.record.root,
          label: payload.label,
          ...(typeof payload.pinned === 'boolean' ? { pinned: payload.pinned } : {}),
          ...(typeof payload.maxVersions === 'number' ? { maxVersions: payload.maxVersions } : {}),
          ...(typeof payload.expectedRevision === 'string'
            ? { expectedRevision: payload.expectedRevision }
            : {}),
        });
        if (!res.ok) throw new ProjectFolderServiceError(res.code);
        return { kind: 'bound', value: res.value };
      },
      'versions.list': async (request) => {
        const disposition = catalog.projectDisposition(request.projectId);
        if (disposition.kind === 'pending') throw new ProjectFolderServiceError('recovery');
        if (disposition.kind !== 'bound') return { kind: 'unbound' };
        const existing = sessions.get(request.projectId);
        if (existing !== undefined) {
          existing.heads?.close();
          await existing.handle.close();
          sessions.delete(request.projectId);
        }
        const res = await listSavedVersions(disposition.record.root);
        if (!res.ok) throw new ProjectFolderServiceError(res.code);
        return { kind: 'bound', value: res.value };
      },
      'versions.restore': async (request) => {
        const payload = (request.payload ?? {}) as Record<string, unknown>;
        if (
          typeof payload !== 'object' ||
          payload === null ||
          Array.isArray(payload) ||
          typeof payload.versionId !== 'string' ||
          (payload.expectedRevision !== undefined &&
            typeof payload.expectedRevision !== 'string') ||
          (payload.preserveLabel !== undefined && typeof payload.preserveLabel !== 'string')
        ) {
          throw new InvalidProjectHeadInputError('Invalid saved version restore request');
        }
        const disposition = catalog.projectDisposition(request.projectId);
        if (disposition.kind === 'pending') throw new ProjectFolderServiceError('recovery');
        if (disposition.kind !== 'bound') return { kind: 'unbound' };
        const existing = sessions.get(request.projectId);
        if (existing !== undefined) {
          existing.heads?.close();
          await existing.handle.close();
          sessions.delete(request.projectId);
        }
        const res = await restoreSavedVersion({
          projectFolder: disposition.record.root,
          versionId: payload.versionId,
          ...(typeof payload.expectedRevision === 'string'
            ? { expectedRevision: payload.expectedRevision }
            : {}),
          ...(typeof payload.preserveLabel === 'string'
            ? { preserveLabel: payload.preserveLabel }
            : {}),
        });
        if (!res.ok) throw new ProjectFolderServiceError(res.code);
        return { kind: 'bound', value: res.value };
      },
    },
    enqueue,
  );
  return {
    dispatch: async (value: unknown) => {
      let revoked: Promise<void> | undefined;
      if (isProjectFolderWorkerRequest(value)) {
        const refuse = (code: string): ProjectFolderWorkerResponse => ({
          version: 1,
          requestId: value.requestId,
          ok: false,
          code,
        });
        if (value.operation === 'prepared-color.inspect') {
          const payload = value.payload;
          if (
            typeof payload !== 'object' ||
            payload === null ||
            Array.isArray(payload) ||
            Object.keys(payload).length !== 2
          )
            return refuse('invalid-input');
          const { attemptId, plan: rawPlan } = payload as Record<string, unknown>;
          let plan: PreparedTrackColorPlan | undefined;
          try {
            if (Buffer.byteLength(JSON.stringify(rawPlan), 'utf8') <= 8192)
              plan = validatePreparedTrackColorPlan(rawPlan, value.projectId);
          } catch {
            /* malformed input */
          }
          if (
            typeof attemptId !== 'string' ||
            !PAIRED_EDIT_SESSION_ID.test(attemptId) ||
            plan === undefined
          )
            return refuse('invalid-input');
          for (const [projectId, pending] of preparedColors)
            if (performance.now() >= pending.deadline) preparedColors.delete(projectId);
          for (const [id, pending] of preparedColorReceipts)
            if (performance.now() >= (pending.receiptDeadline ?? pending.deadline))
              preparedColorReceipts.delete(id);
          if (
            shuttingDown ||
            preparedColors.has(value.projectId) ||
            preparedColors.size >= MAX_PAIRED_OFFERS ||
            preparedColorReceipts.size >= 64 ||
            preparedColorReceipts.has(attemptId)
          )
            return refuse('paired-edit-unavailable');
          preparedColors.set(value.projectId, {
            projectId: value.projectId,
            attemptId,
            plan,
            deadline: performance.now() + PAIRED_EDIT_OFFER_LIFETIME_MS,
            phase: 'inspecting',
          });
        } else if (value.operation === 'prepared-color.apply') {
          const attemptId = preparedColorId(value.payload);
          const attempt = preparedColors.get(value.projectId);
          if (
            attemptId === undefined ||
            attempt === undefined ||
            attempt.attemptId !== attemptId ||
            attempt.phase !== 'ready' ||
            performance.now() >= attempt.deadline ||
            shuttingDown
          )
            return refuse('paired-edit-unavailable');
          // Reserve before entering the queue; revocation remains possible until
          // the synchronous guarded write actually begins.
          attempt.phase = 'submitted';
          attempt.receiptDeadline = performance.now() + PREPARED_COLOR_RECEIPT_LIFETIME_MS;
        } else if (value.operation === 'prepared-color.cancel') {
          const attemptId = preparedColorId(value.payload);
          if (attemptId !== undefined) {
            const current = preparedColors.get(value.projectId);
            const attempt =
              current?.attemptId === attemptId ? current : preparedColorReceipts.get(attemptId);
            cancelPreparedColor(
              value.projectId,
              attemptId,
              attempt?.projectId === value.projectId &&
                attempt.attemptId === attemptId &&
                attempt.phase === 'submitted',
            );
          }
        } else if (value.operation === 'prepared-color.forget') {
          const attemptId = preparedColorId(value.payload);
          const attempt =
            attemptId === undefined ? undefined : preparedColorReceipts.get(attemptId);
          if (attempt !== undefined && attempt.projectId === value.projectId)
            preparedColorReceipts.delete(attempt.attemptId);
        } else if (value.operation === 'close' || value.operation === 'lifecycle.transition') {
          cancelPreparedColor(value.projectId);
        } else if (value.operation === 'shutdown') {
          preparedColors.clear();
          preparedColorReceipts.clear();
        }
      }
      // Revoke a live offer before waiting behind its queued edits. The normal
      // handler also covers an offer whose creation is already queued.
      if (
        typeof value === 'object' &&
        value !== null &&
        (value as { operation?: unknown }).operation === 'paired-edit.revoke' &&
        isProjectFolderWorkerRequest(value)
      ) {
        try {
          revoked = revokePairedEdit(value);
        } catch {
          /* the dispatcher returns the classified refusal */
        }
      }
      const response = await dispatch(value);
      await revoked;
      // A transport drain can be waiting for an aborted check queued behind a
      // control operation. Only wait for it after giving that queue its turn.
      if (shuttingDown) await Promise.all(pairedDrains);
      return response;
    },
    cancelPreviewPreparation: () => {
      previewCancellation.abort();
      void proxyJobs.shutdown();
    },
  };
}

/** Package-only worker runtime. Synchronous source verification must never
 * occupy the folder worker responsible for draining admitted media writes. */
export function createProjectFolderPackageWorkerRuntime(config: WorkerConfiguration) {
  const packages = createFolderPackagePublication(config);
  const dispatch = createProjectFolderWorkerDispatcher({
    'package.prepare': async (request) => prepareSelectedFolderPackage(request),
    'package.verify': async (request) => packages.verify(request),
    'package.publish': (request) => packages.publish(request),
    shutdown: async () => {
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
  const runtime =
    workerData.packageOnly === true
      ? createProjectFolderPackageWorkerRuntime(config)
      : createProjectFolderWorkerRuntime(config);
  parentPort.on('message', (message: unknown) => {
    if (
      typeof message === 'object' &&
      message !== null &&
      !Array.isArray(message) &&
      Object.keys(message).length === 1 &&
      (message as { kind?: unknown }).kind === 'cancel-preview-preparation'
    ) {
      runtime.cancelPreviewPreparation();
      return;
    }
    void runtime.dispatch(message).then((response) => {
      if (response !== undefined) parentPort!.postMessage(response);
    });
  });
}
