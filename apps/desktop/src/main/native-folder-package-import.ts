import { randomBytes } from 'node:crypto';
import type { ProjectFolderWorkerClient } from '../store/project-folder-service.js';
import type { ProjectFolderWorkerResponse } from '../store/project-folder-worker-protocol.js';
import {
  DESKTOP_PACKAGE_ADOPTION_LIMIT_CODE,
  type PackageConfirmed,
  type PackageIdentity,
  type PackageSummary,
  type WorkerPackagePrepared,
  exactKeys,
  isSelectionStamp,
  packageDigest,
  packageId,
  pending,
  record,
  refused,
  sameIdentity,
} from '../store/project-folder-package.js';

const TOKEN = /^[a-f0-9]{48}$/u;
const SELECTION_TTL_MS = 15 * 60 * 1000;
const VERIFY_TIMEOUT_MS = 30_000;
const VERIFY_REFUSALS = new Set([
  'INVALID_REQUEST',
  'PROJECT_PACKAGE_FILE_NOT_FOUND',
  'PROJECT_PACKAGE_FILE_LIMIT',
  'PROJECT_PACKAGE_FILE_CHANGED',
  'PROJECT_PACKAGE_INVALID',
  'PROJECT_PACKAGE_MEDIA_LIMIT',
  'PROJECT_PACKAGE_MEDIA_INTEGRITY',
  'PROJECT_PACKAGE_IMPORT_ID_INVALID',
  'PROJECT_PACKAGE_IMPORT_REQUEST_INVALID',
  'PROJECT_PACKAGE_DIGEST_REQUIRED',
  'PROJECT_PACKAGE_DIGEST_INVALID',
  'PROJECT_PACKAGE_DIGEST_MISMATCH',
  'PROJECT_PACKAGE_FILE_UNAVAILABLE',
  DESKTOP_PACKAGE_ADOPTION_LIMIT_CODE,
]);
const PUBLISH_REFUSALS = new Set([
  'INVALID_REQUEST',
  'PACKAGE_VERIFICATION_UNAVAILABLE',
  'PROJECT_ROOT_UNSAFE',
  'PROJECT_ROOT_UNAVAILABLE',
  'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT',
]);
function workerRefusal(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  return record(value) &&
    exactKeys(value, ['version', 'kind', 'code']) &&
    value.version === 1 &&
    value.kind === 'refused' &&
    typeof value.code === 'string' &&
    allowed.has(value.code)
    ? value.code
    : undefined;
}
type VerificationResult =
  | { readonly kind: 'reply'; readonly reply: ProjectFolderWorkerResponse }
  | { readonly kind: 'timeout' | 'revoked' | 'unavailable' };
const LIMIT = 128 * 1024 * 1024;
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const code = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Z0-9_-]{1,100}$/u.test(value);
const hasControl = (value: string, includeDelete = false): boolean =>
  Array.from(value).some(
    (ch) => ch.charCodeAt(0) <= 31 || (includeDelete && ch.charCodeAt(0) === 127),
  );
const opaqueRevision = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !hasControl(value);

function parseSummary(
  value: unknown,
  projectId: string,
  requestKey: string,
): PackageSummary | undefined {
  if (
    !record(value) ||
    value.version !== 1 ||
    value.projectId !== projectId ||
    value.requestKey !== requestKey ||
    !packageDigest(value.contentDigest) ||
    typeof value.title !== 'string' ||
    value.title.trim() !== value.title ||
    value.title.length === 0 ||
    value.title.length > 255 ||
    hasControl(value.title, true)
  )
    return;
  const media = value.media;
  const documents = value.documents;
  if (
    !record(media) ||
    !exactKeys(media, ['embedded', 'missing', 'verifiedBytes']) ||
    !count(media.embedded) ||
    media.embedded > 10_000 ||
    !count(media.missing) ||
    !count(media.verifiedBytes) ||
    media.verifiedBytes > LIMIT ||
    !record(documents) ||
    !exactKeys(documents, ['compositions', 'assets', 'graph', 'artifacts', 'lookInstances']) ||
    !count(documents.compositions) ||
    !count(documents.assets) ||
    !count(documents.lookInstances) ||
    typeof documents.graph !== 'boolean' ||
    typeof documents.artifacts !== 'boolean' ||
    documents.assets !== media.embedded + media.missing
  )
    return;
  return {
    projectId,
    requestKey,
    contentDigest: value.contentDigest,
    title: value.title,
    media: { embedded: media.embedded, missing: media.missing, verifiedBytes: media.verifiedBytes },
    documents: {
      compositions: documents.compositions,
      assets: documents.assets,
      graph: documents.graph,
      artifacts: documents.artifacts,
      lookInstances: documents.lookInstances,
    },
  };
}

type Selection = {
  readonly token: string;
  readonly path: string;
  readonly stamp: WorkerPackagePrepared['stamp'];
  readonly summary: PackageSummary;
  readonly deadline: number;
};
type Retained = {
  readonly identity: PackageIdentity;
  confirmed?: PackageConfirmed;
  confirmedToken?: string;
};

export interface NativeFolderPackageImportOptions {
  readonly worker: Pick<ProjectFolderWorkerClient, 'request'>;
  /** Main-owned native chooser. There is no renderer-supplied path. */
  readonly choosePackage: () => Promise<string | undefined>;
  readonly now?: () => number;
  /** Host-owned bound; tests may use a shorter wait. */
  readonly verificationTimeoutMs?: number;
}

/**
 * One bounded selection per owning renderer lifetime. Once apply is submitted,
 * retain its identity on any uncertain outcome; cancellation never deletes data.
 * The renderer must persist the exact identity before applying and reselect the
 * same digest after process restart. Native creation owns durable replay.
 */
export function createNativeFolderPackageImport(options: NativeFolderPackageImportOptions) {
  let selection: Selection | undefined;
  let retained: Retained | undefined;
  let selecting = false;
  let publication: Promise<unknown> | undefined;
  let verification: AbortController | undefined;
  let epoch = 0;
  let closing = false;
  const now = options.now ?? Date.now;
  const worker = options.worker;

  const revoke = () => {
    epoch++;
    selection = undefined;
    verification?.abort();
  };
  const retainedReply = (id: PackageIdentity, reason: string) => {
    if (retained !== undefined && sameIdentity(retained.identity, id)) return pending(id, reason);
    return refused(reason);
  };

  /** Cancel only the main-side wait. The read-only worker may still finish,
   * but cannot publish without a later, separately admitted request. */
  async function verifyReadOnly(
    projectId: string,
    operation: 'package.prepare' | 'package.verify',
    payload: unknown,
  ): Promise<VerificationResult> {
    const controller = new AbortController();
    verification = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      const cancel = new Promise<VerificationResult>((resolve) => {
        abort = () => resolve({ kind: 'revoked' });
        controller.signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(
          () => resolve({ kind: 'timeout' }),
          options.verificationTimeoutMs ?? VERIFY_TIMEOUT_MS,
        );
      });
      const work: Promise<VerificationResult> = Promise.resolve()
        .then(() =>
          controller.signal.aborted
            ? Promise.reject(new Error('Verification revoked'))
            : worker.request(projectId, operation, payload),
        )
        .then(
          (reply) => ({ kind: 'reply', reply }),
          () => ({ kind: 'unavailable' }),
        );
      return await Promise.race([work, cancel]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (abort !== undefined) controller.signal.removeEventListener('abort', abort);
      if (verification === controller) verification = undefined;
    }
  }

  const verificationCode = (result: Exclude<VerificationResult, { kind: 'reply' }>) =>
    result.kind === 'timeout'
      ? 'VERIFICATION_TIMEOUT'
      : result.kind === 'revoked'
        ? 'OWNER_REVOKED'
        : 'VERIFICATION_UNAVAILABLE';

  async function invoke(input: unknown): Promise<unknown> {
    if (
      !record(input) ||
      input.version !== 1 ||
      !packageId(input.projectId) ||
      !packageId(input.requestKey)
    )
      return refused('INVALID_REQUEST');
    const projectId = input.projectId;
    const requestKey = input.requestKey;
    if (input.action === 'prepare') {
      const hasDigest = Object.hasOwn(input, 'expectedPackageDigest');
      if (
        !exactKeys(
          input,
          hasDigest
            ? ['version', 'action', 'projectId', 'requestKey', 'expectedPackageDigest']
            : ['version', 'action', 'projectId', 'requestKey'],
        ) ||
        (hasDigest && !packageDigest(input.expectedPackageDigest))
      )
        return refused('INVALID_REQUEST');
      const expected = hasDigest ? (input.expectedPackageDigest as string) : undefined;
      if (closing || selecting || verification !== undefined || publication !== undefined)
        return refused('IMPORT_BUSY');
      if (
        retained !== undefined &&
        (expected === undefined ||
          !sameIdentity(retained.identity, { projectId, requestKey, contentDigest: expected }))
      )
        return refused('RECONCILIATION_REQUIRED');
      // A resumed request must remain pinned even if the chooser is canceled,
      // or its bytes fail verification. No second identity may be allocated.
      if (expected !== undefined && retained === undefined)
        retained = { identity: { projectId, requestKey, contentDigest: expected } };
      selection = undefined;
      const ownerEpoch = epoch;
      selecting = true;
      try {
        const path = await options.choosePackage();
        if (closing || ownerEpoch !== epoch) return refused('OWNER_REVOKED');
        if (path === undefined) return { version: 1, kind: 'canceled', projectId, requestKey };
        const checked = await verifyReadOnly(projectId, 'package.prepare', {
          path,
          requestKey,
          ...(expected === undefined ? {} : { expectedPackageDigest: expected }),
        });
        if (closing || ownerEpoch !== epoch) return refused('OWNER_REVOKED');
        if (checked.kind !== 'reply') return refused(verificationCode(checked));
        const reply = checked.reply;
        if (!reply.ok || !record(reply.value)) return refused('PACKAGE_PREPARE_UNAVAILABLE');
        const value = reply.value;
        const denied = workerRefusal(value, VERIFY_REFUSALS);
        if (denied !== undefined) return refused(denied);
        const summary = parseSummary(value, projectId, requestKey);
        if (
          value.kind !== 'prepared' ||
          summary === undefined ||
          (expected !== undefined && summary.contentDigest !== expected) ||
          !isSelectionStamp(value.stamp)
        )
          return refused('INVALID_PREPARE_RECEIPT');
        const token = randomBytes(24).toString('hex');
        selection = {
          token,
          path,
          stamp: value.stamp,
          summary,
          deadline: now() + SELECTION_TTL_MS,
        };
        return { version: 1, kind: 'prepared', token, ...summary };
      } catch {
        return refused('PACKAGE_PREPARE_UNAVAILABLE');
      } finally {
        selecting = false;
      }
    }

    const action = input.action;
    if (action !== 'apply' && action !== 'cancel' && action !== 'acknowledge')
      return refused('INVALID_REQUEST');
    if (
      !exactKeys(
        input,
        action === 'acknowledge'
          ? ['version', 'action', 'projectId', 'requestKey', 'contentDigest', 'token', 'revision']
          : ['version', 'action', 'projectId', 'requestKey', 'contentDigest', 'token'],
      ) ||
      !packageDigest(input.contentDigest) ||
      typeof input.token !== 'string' ||
      !TOKEN.test(input.token) ||
      (action === 'acknowledge' && !opaqueRevision(input.revision))
    )
      return refused('INVALID_REQUEST');
    const identity = { projectId, requestKey, contentDigest: input.contentDigest };
    const selected = selection;
    if (
      selected === undefined ||
      selected.token !== input.token ||
      !sameIdentity(selected.summary, identity)
    )
      return retained !== undefined && sameIdentity(retained.identity, identity)
        ? pending(identity, 'SELECTION_UNAVAILABLE')
        : refused('SELECTION_UNAVAILABLE');
    if (action === 'acknowledge') {
      if (
        publication !== undefined ||
        retained?.confirmed === undefined ||
        retained.confirmedToken !== selected.token ||
        !sameIdentity(retained.identity, identity) ||
        retained.confirmed.revision !== input.revision
      )
        return retainedReply(identity, 'RECONCILIATION_REQUIRED');
      selection = undefined;
      retained = undefined;
      return { version: 1, kind: 'released', ...identity };
    }
    if (action === 'cancel') {
      if (retained !== undefined) return retainedReply(identity, 'RECONCILIATION_REQUIRED');
      selection = undefined;
      return { version: 1, kind: 'canceled', projectId, requestKey };
    }
    if (verification !== undefined || publication !== undefined)
      return pending(identity, 'IMPORT_IN_PROGRESS');
    if (closing) return retainedReply(identity, 'OWNER_REVOKED');
    if (now() >= selected.deadline) {
      selection = undefined;
      return retainedReply(identity, 'SELECTION_EXPIRED');
    }
    const wasRetained = retained !== undefined;
    const priorConfirmed = retained?.confirmed;
    retained = { identity, ...(priorConfirmed === undefined ? {} : { confirmed: priorConfirmed }) };
    const ownerEpoch = epoch;
    const deniedBeforePublication = (reason: string) => {
      if (!wasRetained) {
        retained = undefined;
        return refused(reason);
      }
      return pending(identity, reason);
    };
    const checked = await verifyReadOnly(projectId, 'package.verify', {
      path: selected.path,
      requestKey,
      contentDigest: identity.contentDigest,
      stamp: selected.stamp,
    });
    if (closing || ownerEpoch !== epoch || selection !== selected)
      return pending(identity, 'OWNER_REVOKED');
    if (checked.kind !== 'reply') return pending(identity, verificationCode(checked));
    if (!checked.reply.ok || !record(checked.reply.value))
      return pending(identity, 'VERIFICATION_UNAVAILABLE');
    const checkedValue = checked.reply.value;
    const denied = workerRefusal(checkedValue, VERIFY_REFUSALS);
    if (denied !== undefined) return deniedBeforePublication(denied);
    const checkedSummary = parseSummary(checkedValue, projectId, requestKey);
    if (
      checkedValue.kind !== 'verified' ||
      !exactKeys(checkedValue, [
        'version',
        'kind',
        'projectId',
        'requestKey',
        'contentDigest',
        'title',
        'media',
        'documents',
        'stageToken',
      ]) ||
      checkedSummary === undefined ||
      !sameIdentity(checkedSummary, identity) ||
      JSON.stringify(checkedSummary) !== JSON.stringify(selected.summary) ||
      typeof checkedValue.stageToken !== 'string' ||
      !TOKEN.test(checkedValue.stageToken)
    )
      return pending(identity, 'INVALID_VERIFICATION_RECEIPT');
    if (now() >= selected.deadline) return pending(identity, 'SELECTION_EXPIRED');
    // No await between the final owner/selection check and admission. From
    // here close/quit waits for this publication, not for read-only verification.
    const stageToken = checkedValue.stageToken;
    const task = Promise.resolve().then(async (): Promise<unknown> => {
      try {
        const reply = await worker.request(projectId, 'package.publish', {
          requestKey,
          contentDigest: identity.contentDigest,
          stageToken,
        });
        if (!reply.ok || !record(reply.value)) return pending(identity, 'PUBLICATION_UNCONFIRMED');
        const value = reply.value;
        const denied = workerRefusal(value, PUBLISH_REFUSALS);
        if (denied !== undefined) return deniedBeforePublication(denied);
        if (
          value.version === 1 &&
          value.kind === 'pending' &&
          value.projectId === projectId &&
          value.requestKey === requestKey &&
          value.contentDigest === identity.contentDigest &&
          code(value.code)
        )
          return pending(identity, value.code, value.cleanupWarning === true ? true : undefined);
        const summary = parseSummary(value, projectId, requestKey);
        if (
          value.kind !== 'confirmed' ||
          !exactKeys(value, [
            'version',
            'kind',
            'projectId',
            'requestKey',
            'contentDigest',
            'title',
            'media',
            'documents',
            'baseRevision',
            'revision',
            'replayed',
            ...(Object.hasOwn(value, 'cleanupWarning') ? ['cleanupWarning'] : []),
          ]) ||
          (Object.hasOwn(value, 'cleanupWarning') && value.cleanupWarning !== true) ||
          summary === undefined ||
          !sameIdentity(summary, identity) ||
          JSON.stringify(summary) !== JSON.stringify(selected.summary) ||
          value.baseRevision !== null ||
          !opaqueRevision(value.revision) ||
          typeof value.replayed !== 'boolean' ||
          (priorConfirmed !== undefined && value.revision !== priorConfirmed.revision)
        )
          return pending(identity, 'INVALID_CREATION_RECEIPT');
        const confirmed: PackageConfirmed = {
          version: 1,
          kind: 'confirmed',
          ...summary,
          baseRevision: null,
          revision: value.revision,
          replayed: value.replayed,
          ...(value.cleanupWarning === true ? { cleanupWarning: true } : {}),
        };
        retained = { identity, confirmed, confirmedToken: selected.token };
        return confirmed;
      } catch {
        return pending(identity, 'PUBLICATION_UNCONFIRMED');
      }
    });
    publication = task;
    try {
      return await task;
    } finally {
      if (publication === task) publication = undefined;
    }
  }

  return {
    invoke,
    revoke,
    hasPublication: () => publication !== undefined,

    stop: async () => {
      closing = true;
      revoke();
      await publication;
    },
  };
}
