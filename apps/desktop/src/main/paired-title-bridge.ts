import { randomUUID } from 'node:crypto';
import {
  createPreparedEditPlan,
  InvalidProjectHeadInputError,
  PREPARED_EDIT_POLICY,
  StaleProjectHeadError,
} from '@joy-media/project-persistence/desktop';
import { isAllowedEditorOrigin, originOfPageUrl } from '../origin-policy.js';
import {
  ProjectFolderWorkerOutcomeUnknownError,
  type PreparedColorInspection,
} from '../store/project-folder-service.js';
import { ProjectFolderServiceError } from '../store/project-folder-worker-protocol.js';
import { PreparedPlanReadError, type readPreparedPlan } from './prepared-plan-import.js';
import {
  PairedTitleOutcomeUnknownError,
  type PairedTitleActionRequest,
} from './paired-title-action.js';

export async function withInspectionTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  void work.catch(() => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type Plan = Extract<PairedTitleActionRequest, { plan: unknown }>['plan'];
type Verb = PairedTitleActionRequest['verb'];
type Reply =
  | { kind: 'prepared' }
  | { kind: 'applied' | 'undone'; revision: string }
  | { kind: 'stale'; currentRevision: string | null }
  | { kind: 'stale' }
  | { kind: 'already-applied'; revision: string }
  | { kind: 'applied-head-moved'; revision: string; appliedRevision: string }
  | { kind: 'receipt-unattributed'; revision: string }
  | { kind: 'revoked' | 'registered' | 'refused' }
  | {
      kind: 'rejected';
      reason:
        | 'invalid-plan'
        | 'too-large'
        | 'not-a-file'
        | 'unreadable'
        | 'wrong-project'
        | 'operation-rejected'
        | 'unsafe-path'
        | 'request-conflict'
        | 'request-retired'
        | 'project-trashed'
        | 'project-changed';
    }
  | {
      kind: 'applied';
      revision: string;
      plan: { digest: string; compositionId: string; trackId: string; color: string };
    }
  | {
      kind:
        | 'cancelled'
        | 'unavailable'
        | 'remount-required'
        | 'rejected'
        | 'busy'
        | 'invalid-request'
        | 'unknown';
    };

const identity = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const requestKey = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const titleControl = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isIdentity(value: unknown): value is string {
  return typeof value === 'string' && identity.test(value);
}

/** Allow only the packaged editor's actual main frame, including after a native prompt. */
export function isPairedTitleMainFrame(
  event: { readonly sender: unknown; readonly senderFrame: { readonly url: string } | null },
  window: { readonly webContents: { readonly mainFrame: unknown } } | undefined,
): boolean {
  if (
    window === undefined ||
    event.sender !== window.webContents ||
    event.senderFrame !== window.webContents.mainFrame
  )
    return false;
  const origin = originOfPageUrl(event.senderFrame?.url ?? '');
  return origin !== undefined && isAllowedEditorOrigin(origin, true);
}

export function createPairedTitleBridge(dependencies: {
  choosePlan?: (signal: AbortSignal) => Promise<string | undefined>;
  readPlan?: typeof readPreparedPlan;
  inspectPlan?: (
    projectId: string,
    plan: Awaited<ReturnType<typeof readPreparedPlan>>['plan'],
    signal: AbortSignal,
  ) => Promise<PreparedColorInspection>;
  confirmPlan?: (
    offer: Awaited<ReturnType<typeof readPreparedPlan>>,
    signal: AbortSignal,
  ) => Promise<boolean>;
  isFolderBound?: (projectId: string) => Promise<boolean>;
  verifyMount: (projectId: string, revision: string) => Promise<boolean>;
  confirm: (
    target: { verb: Verb; projectId: string; revision: string; title: string },
    signal: AbortSignal,
  ) => Promise<boolean>;
  confirmColor?: (
    target: {
      projectId: string;
      revision: string;
      compositionId: string;
      trackId: string;
      color: string;
    },
    signal: AbortSignal,
  ) => Promise<boolean>;
  runColor?: (
    target: {
      projectId: string;
      revision: string;
      compositionId: string;
      trackId: string;
      color: string;
      requestId: string;
    },
    signal: AbortSignal,
  ) => Promise<unknown>;
  run: (
    projectId: string,
    revision: string,
    request: PairedTitleActionRequest,
    signal: AbortSignal,
  ) => Promise<object>;
}) {
  let pending: { projectId: string; mountId?: string; controller: AbortController } | undefined;
  let prepared: { plan: Plan; appliedRevision?: string } | undefined;
  const mounts = new Map<number, { projectId: string; mountId: string }>();
  const opened = new Map<number, string>();
  const retired = new Set<string>();
  const sequences = new Map<number, number>();
  const advance = (key: number) => {
    const n = (sequences.get(key) ?? 0) + 1;
    sequences.set(key, n);
    return n;
  };
  const dialogsOpen = new Set<number>();
  const readsOpen = new Set<number>();

  const retireWindow = (windowKey: number) => {
    const mount = mounts.get(windowKey);
    if (!mount) return;
    retired.add(mount.mountId);
    mounts.delete(windowKey);
    if (pending?.projectId === mount.projectId && pending.mountId === mount.mountId) {
      const operation = pending;
      pending = undefined;
      operation.controller.abort();
    }
  };
  const folderBound = async (projectId: string) => {
    try {
      return (
        dependencies.isFolderBound === undefined || (await dependencies.isFolderBound(projectId))
      );
    } catch {
      return false;
    }
  };

  return {
    noteClosed(windowKey: number, projectId: string) {
      advance(windowKey);
      if (opened.get(windowKey) === projectId) {
        opened.delete(windowKey);
        retireWindow(windowKey);
      }
    },
    forgetWindow(windowKey: number) {
      advance(windowKey);
      opened.delete(windowKey);
      retireWindow(windowKey);
    },
    cancel(projectId?: string) {
      for (const [key, mount] of mounts) {
        if (projectId === undefined || mount.projectId === projectId) {
          retired.add(mount.mountId);
          mounts.delete(key);
        }
      }
      if (projectId === undefined || pending?.projectId === projectId) {
        const previous = pending;
        if (previous?.mountId !== undefined) pending = undefined;
        previous?.controller.abort();
      }
      if (projectId === undefined || prepared?.plan.projectId === projectId) prepared = undefined;
    },
    async dispatch(payload: unknown, isCurrent: () => boolean, windowKey = 0): Promise<Reply> {
      if (!isCurrent()) return { kind: 'unavailable' };
      const input = record(payload);
      if (input.verb === 'prepared-plan-register') {
        if (
          input.version !== 1 ||
          Object.keys(input).length !== 5 ||
          !isIdentity(input.projectId) ||
          !isIdentity(input.revision) ||
          typeof input.mountId !== 'string' ||
          !requestKey.test(input.mountId)
        )
          return { kind: 'invalid-request' };
        const sequence = advance(windowKey);
        if (
          retired.has(input.mountId) ||
          [...mounts].some(([key, mount]) => key !== windowKey && mount.mountId === input.mountId)
        )
          return { kind: 'refused' };
        try {
          if (!(await dependencies.verifyMount(input.projectId, input.revision)))
            return { kind: 'refused' };
        } catch {
          return { kind: 'refused' };
        }
        if (
          !isCurrent() ||
          sequences.get(windowKey) !== sequence ||
          retired.has(input.mountId) ||
          [...mounts].some(
            ([key, mount]) => key !== windowKey && mount.mountId === input.mountId,
          ) ||
          mounts.get(windowKey)?.mountId === input.mountId
        )
          return { kind: 'refused' };
        retireWindow(windowKey);
        opened.set(windowKey, input.projectId);
        mounts.set(windowKey, { projectId: input.projectId, mountId: input.mountId });
        return { kind: 'registered' };
      }
      if (input.verb === 'prepared-plan-revoke') {
        if (
          input.version !== 1 ||
          Object.keys(input).length !== 4 ||
          !isIdentity(input.projectId) ||
          typeof input.mountId !== 'string' ||
          !requestKey.test(input.mountId)
        )
          return { kind: 'invalid-request' };
        const mount = mounts.get(windowKey);
        advance(windowKey);
        if (mount?.mountId === input.mountId) {
          opened.delete(windowKey);
          retireWindow(windowKey);
        }
        retired.add(input.mountId);
        if (pending?.mountId === input.mountId) {
          const previous = pending;
          pending = undefined;
          previous.controller.abort();
        }
        return { kind: 'revoked' };
      }
      if (input.verb === 'prepared-plan') {
        const { projectId, mountId, expectedRevision } = input;
        if (
          input.version !== 1 ||
          Object.keys(input).length !== 5 ||
          !isIdentity(projectId) ||
          !isIdentity(expectedRevision) ||
          typeof mountId !== 'string' ||
          !requestKey.test(mountId)
        )
          return { kind: 'invalid-request' };
        const mount = mounts.get(windowKey);
        if (retired.has(mountId) || mount?.mountId !== mountId) return { kind: 'remount-required' };
        if (opened.get(windowKey) !== projectId || mount.projectId !== projectId)
          return { kind: 'unavailable' };
        if (pending !== undefined || dialogsOpen.has(windowKey) || readsOpen.has(windowKey))
          return { kind: 'busy' };
        const { choosePlan, readPlan, inspectPlan, confirmPlan } = dependencies;
        if (!choosePlan || !readPlan || !inspectPlan || !confirmPlan)
          return { kind: 'unavailable' };
        const controller = new AbortController();
        const operation = { projectId, mountId, controller };
        pending = operation;
        const active = () =>
          !controller.signal.aborted &&
          !retired.has(mountId) &&
          isCurrent() &&
          pending === operation &&
          opened.get(windowKey) === projectId &&
          mounts.get(windowKey)?.projectId === projectId &&
          mounts.get(windowKey)?.mountId === mountId;
        const abortable = <T>(work: Promise<T>): Promise<T> =>
          new Promise((resolve, reject) => {
            const abort = () => reject(new Error('Aborted'));
            if (controller.signal.aborted) {
              abort();
              return;
            }
            controller.signal.addEventListener('abort', abort, { once: true });
            work
              .then(resolve, reject)
              .finally(() => controller.signal.removeEventListener('abort', abort));
          });
        const failure = (error: unknown): Reply =>
          error instanceof StaleProjectHeadError
            ? { kind: 'stale' }
            : error instanceof PreparedPlanReadError
              ? { kind: 'rejected', reason: error.code }
              : error instanceof InvalidProjectHeadInputError
                ? { kind: 'rejected', reason: 'invalid-plan' }
                : error instanceof ProjectFolderServiceError && error.code === 'stale'
                  ? { kind: 'stale' }
                  : error instanceof ProjectFolderServiceError &&
                      ['busy', 'publication-in-progress', 'lifecycle-conflict'].includes(error.code)
                    ? { kind: 'busy' }
                    : error instanceof ProjectFolderServiceError && error.code === 'invalid-input'
                      ? { kind: 'rejected', reason: 'invalid-plan' }
                      : error instanceof ProjectFolderServiceError &&
                          error.code === 'request-retired'
                        ? { kind: 'rejected', reason: 'request-retired' }
                        : error instanceof ProjectFolderServiceError && error.code === 'trashed'
                          ? { kind: 'rejected', reason: 'project-trashed' }
                          : error instanceof ProjectFolderServiceError && error.code === 'changed'
                            ? { kind: 'rejected', reason: 'project-changed' }
                            : error instanceof ProjectFolderServiceError &&
                                error.code === 'request-conflict'
                              ? { kind: 'rejected', reason: 'request-conflict' }
                              : error instanceof ProjectFolderServiceError &&
                                  ['EDIT_OPERATION_REJECTED', 'EDIT_TRACK_DECK_MISMATCH'].includes(
                                    error.code,
                                  )
                                ? { kind: 'rejected', reason: 'operation-rejected' }
                                : { kind: 'unavailable' };
        try {
          if (dependencies.isFolderBound && !(await folderBound(projectId)))
            return { kind: 'unavailable' };
          if (!active()) return { kind: 'unavailable' };
          dialogsOpen.add(windowKey);
          const chooser = (() => {
            try {
              return choosePlan(controller.signal);
            } catch (error) {
              return Promise.reject(error);
            }
          })().finally(() => {
            dialogsOpen.delete(windowKey);
          });
          const path = await abortable(chooser);
          if (!active()) return { kind: 'unavailable' };
          if (path === undefined) return { kind: 'cancelled' };
          readsOpen.add(windowKey);
          const reader = (() => {
            try {
              return readPlan(path, projectId, controller.signal);
            } catch (error) {
              return Promise.reject(error);
            }
          })().finally(() => {
            readsOpen.delete(windowKey);
          });
          const offer = await abortable(reader);
          if (!active()) return { kind: 'unavailable' };
          const handle = await inspectPlan(projectId, offer.plan, controller.signal);
          if (handle.kind === 'already-applied')
            return active()
              ? { kind: 'already-applied', revision: handle.currentRevision }
              : { kind: 'unavailable' };
          const cancel = async () => {
            await handle.cancel().catch(() => undefined);
          };
          if (!active()) {
            await cancel();
            return { kind: 'unavailable' };
          }
          if (offer.plan.baseRevision !== expectedRevision) {
            await cancel();
            return { kind: 'stale' };
          }
          let confirmed: boolean;
          try {
            confirmed = await confirmPlan(offer, controller.signal);
          } catch {
            await cancel();
            return active() ? { kind: 'cancelled' } : { kind: 'unavailable' };
          }
          if (!active()) {
            await cancel();
            return { kind: 'unavailable' };
          }
          if (!confirmed) {
            await cancel();
            return { kind: 'cancelled' };
          }
          if (dependencies.isFolderBound && !(await folderBound(projectId))) {
            await cancel();
            return { kind: 'unavailable' };
          }
          if (!active()) {
            await cancel();
            return { kind: 'unavailable' };
          }
          const plan = {
            digest: offer.digest,
            compositionId: offer.plan.operation.compositionId,
            trackId: offer.plan.operation.trackId,
            color: offer.plan.operation.color,
          };
          const reconcile = async (): Promise<Reply> => {
            try {
              const receipt = await handle.reconcile();
              if (receipt.kind === 'receipt-found' && isIdentity(receipt.currentRevision))
                return receipt.attribution === 'this-attempt'
                  ? receipt.currentRevision === receipt.receipt.resultingRevision
                    ? { kind: 'applied', revision: receipt.receipt.resultingRevision, plan }
                    : {
                        kind: 'applied-head-moved',
                        revision: receipt.currentRevision,
                        appliedRevision: receipt.receipt.resultingRevision,
                      }
                  : { kind: 'receipt-unattributed', revision: receipt.currentRevision };
            } catch {
              /* Outcome remains unknown. */
            }
            return { kind: 'unknown' };
          };
          try {
            const outcome = record(await handle.apply());
            if (
              !active() ||
              !isIdentity(outcome.currentRevision) ||
              (outcome.kind !== 'applied' && outcome.kind !== 'already-applied')
            )
              return await reconcile();
            return outcome.kind === 'already-applied'
              ? { kind: 'already-applied', revision: outcome.currentRevision }
              : { kind: 'applied', revision: outcome.currentRevision, plan };
          } catch (error) {
            if (error instanceof ProjectFolderWorkerOutcomeUnknownError || !active())
              return await reconcile();
            return failure(error);
          }
        } catch (error) {
          return failure(error);
        } finally {
          if (pending === operation) pending = undefined;
        }
      }
      if (input.verb === 'track-color') {
        const { projectId, expectedRevision, compositionId, trackId, color } = input;
        if (
          input.version !== 1 ||
          Object.keys(input).length !== 7 ||
          !isIdentity(projectId) ||
          !isIdentity(expectedRevision) ||
          !isIdentity(compositionId) ||
          !isIdentity(trackId) ||
          typeof color !== 'string' ||
          ![
            'violet',
            'iris',
            'caribbean',
            'lavender',
            'cerulean',
            'forest',
            'rose',
            'mango',
            'default',
          ].includes(color)
        )
          return { kind: 'invalid-request' };
        if (pending !== undefined) return { kind: 'busy' };
        if (!dependencies.confirmColor || !dependencies.runColor) return { kind: 'unavailable' };
        const controller = new AbortController();
        pending = { projectId, controller };
        try {
          const target = { projectId, revision: expectedRevision, compositionId, trackId, color };
          if (
            !(await dependencies.confirmColor(target, controller.signal)) ||
            controller.signal.aborted ||
            !isCurrent()
          )
            return { kind: 'cancelled' };
          const response = record(
            await dependencies.runColor({ ...target, requestId: randomUUID() }, controller.signal),
          );
          if (controller.signal.aborted || !isCurrent()) return { kind: 'unknown' };
          if (
            response.ok === false &&
            response.code === 'stale' &&
            Object.keys(response).length === 3 &&
            (response.currentRevision === null || isIdentity(response.currentRevision))
          )
            return { kind: 'stale', currentRevision: response.currentRevision };
          if (response.ok !== true) return { kind: 'unknown' };
          const bound = record(response.value);
          const receipt = record(bound.value);
          if (
            bound.kind !== 'bound' ||
            receipt.projectId !== projectId ||
            receipt.baseRevision !== expectedRevision ||
            !isIdentity(receipt.resultingRevision) ||
            receipt.resultingRevision === expectedRevision
          )
            return { kind: 'unknown' };
          return { kind: 'applied', revision: receipt.resultingRevision };
        } catch (error) {
          if (
            !controller.signal.aborted &&
            isCurrent() &&
            error instanceof StaleProjectHeadError &&
            (error.currentRevision === null || isIdentity(error.currentRevision))
          )
            return { kind: 'stale', currentRevision: error.currentRevision };
          return { kind: 'unknown' };
        } finally {
          pending = undefined;
        }
      }
      const { version, verb, projectId, expectedRevision, title } = input;
      if (
        version !== 1 ||
        !isIdentity(projectId) ||
        !isIdentity(expectedRevision) ||
        (verb !== 'prepare' && verb !== 'apply' && verb !== 'undo')
      )
        return { kind: 'invalid-request' };
      if (pending !== undefined) return { kind: 'busy' };

      let request: PairedTitleActionRequest;
      if (verb === 'prepare') {
        if (
          Object.keys(input).length !== 5 ||
          typeof title !== 'string' ||
          title.trim().length === 0 ||
          title.length > 120 ||
          titleControl.test(title)
        ) {
          return { kind: 'invalid-request' };
        }
        request = {
          verb,
          operation: {
            kind: 'text.insertTemplate',
            templateId: 'clean-title',
            content: title,
            startUs: 0,
            durationUs: 2_000_000,
            placementPreset: 'center',
          },
        };
      } else {
        if (Object.keys(input).length !== 4) return { kind: 'invalid-request' };
        if (prepared?.plan.projectId !== projectId) return { kind: 'rejected' };
        const revision =
          verb === 'apply' && prepared.appliedRevision === undefined
            ? prepared.plan.baseRevision
            : verb === 'undo'
              ? prepared.appliedRevision
              : undefined;
        if (revision === undefined || revision !== expectedRevision) return { kind: 'rejected' };
        request = { verb, plan: prepared.plan };
      }

      const controller = new AbortController();
      pending = { projectId, controller };
      const { signal } = controller;
      const operation = request.verb === 'prepare' ? request.operation : request.plan.operation;
      const active = () => !signal.aborted && isCurrent();
      const unknown = (): Reply => {
        prepared = undefined;
        return { kind: 'unknown' };
      };
      try {
        const confirmed = await dependencies.confirm(
          { verb, projectId, revision: expectedRevision, title: operation.content },
          signal,
        );
        if (!confirmed || !active()) return { kind: 'cancelled' };
        const result = record(await dependencies.run(projectId, expectedRevision, request, signal));
        if (
          result.kind === 'stale' &&
          Object.keys(result).length === 2 &&
          (result.currentRevision === null || isIdentity(result.currentRevision))
        ) {
          return { kind: 'stale', currentRevision: result.currentRevision };
        }
        if (!active()) return verb === 'prepare' ? { kind: 'cancelled' } : unknown();

        if (
          verb === 'prepare' &&
          result.kind === 'prepared-edit' &&
          typeof result.requestKey === 'string' &&
          requestKey.test(result.requestKey)
        ) {
          const plan = createPreparedEditPlan(
            projectId,
            expectedRevision,
            result.requestKey,
            operation,
            PREPARED_EDIT_POLICY,
          );
          const returnedOperation = record(result.operation);
          if (
            Object.keys(result).length === Object.keys(plan).length &&
            result.version === plan.version &&
            result.projectId === projectId &&
            result.baseRevision === expectedRevision &&
            result.policyDigest === plan.policyDigest &&
            result.operationDigest === plan.operationDigest &&
            Object.keys(returnedOperation).length === Object.keys(operation).length &&
            Object.entries(operation).every(([key, value]) => returnedOperation[key] === value)
          ) {
            prepared = { plan };
            return { kind: 'prepared' };
          }
        }
        if (
          verb !== 'prepare' &&
          result.version === 1 &&
          result.kind === 'edit-receipt' &&
          Object.keys(result).length === 3
        ) {
          const receipt = record(result.receipt);
          if (
            Object.keys(receipt).length === 3 &&
            receipt.projectId === projectId &&
            receipt.baseRevision === expectedRevision &&
            isIdentity(receipt.resultingRevision) &&
            receipt.resultingRevision !== expectedRevision
          ) {
            const revision = receipt.resultingRevision;
            if (verb === 'apply' && request.verb === 'apply') {
              prepared = { plan: request.plan, appliedRevision: revision };
              return { kind: 'applied', revision };
            }
            prepared = undefined;
            return { kind: 'undone', revision };
          }
        }
        if (
          (result.kind === 'edit-rejected' &&
            Object.keys(result).length === 2 &&
            typeof result.code === 'string' &&
            /^EDIT_[A-Z_]+$/u.test(result.code)) ||
          (Object.keys(result).length === 1 &&
            [
              'invalid-operation',
              'invalid-plan',
              'plan-limit',
              'request-conflict',
              'request-retired',
              'unsupported-operation',
            ].some((kind) => kind === result.kind))
        ) {
          if (verb !== 'prepare') prepared = undefined;
          return { kind: 'rejected' };
        }
        return verb === 'prepare' ? { kind: 'unavailable' } : unknown();
      } catch (error) {
        if (error instanceof PairedTitleOutcomeUnknownError && verb !== 'prepare') return unknown();
        if (
          error instanceof StaleProjectHeadError &&
          (error.currentRevision === null || isIdentity(error.currentRevision))
        ) {
          return { kind: 'stale', currentRevision: error.currentRevision };
        }
        return { kind: 'unavailable' };
      } finally {
        pending = undefined;
      }
    },
  };
}
