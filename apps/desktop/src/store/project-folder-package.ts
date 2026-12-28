import { randomBytes } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import {
  createFolderProject,
  prepareFolderProjectPackage,
  ProjectPackageInspectionError,
  ProjectPackageUnpackError,
  readVerifiedSelectedProjectPackageFile,
  resolveNonSymlinkRealPath,
  type NativePackageSelectionStamp,
} from '@joy-media/project-persistence/desktop';
import type { ProjectFolderWorkerRequest } from './project-folder-worker-protocol.js';

export const PACKAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
export const PACKAGE_DIGEST = /^[a-f0-9]{64}$/u;

/**
 * Desktop's native EditorSession adoption has separate 4 MiB normalized-bundle
 * and fresh-namespace value limits. Reserve 64 KiB for the five initial
 * snapshot/log envelopes (including graph/artifact wrappers and project IDs).
 * This is a conservative admission limit, not a browser quota reservation.
 * Only the app-facing package route uses it; CLI and native head limits stay
 * unchanged. Measure the final remapped destination bundle, never source-file
 * size or embedded original bytes.
 */
export const DESKTOP_PACKAGE_ADOPTION_MAX_BUNDLE_BYTES = 4 * 1024 * 1024 - 64 * 1024;
export const DESKTOP_PACKAGE_ADOPTION_LIMIT_CODE = 'PROJECT_PACKAGE_ADOPTION_LIMIT';

function exceedsDesktopAdoptionLimit(
  plan: ReturnType<typeof prepareFolderProjectPackage>,
): boolean {
  return (
    Buffer.byteLength(JSON.stringify(plan.commit.bundle), 'utf8') >
    DESKTOP_PACKAGE_ADOPTION_MAX_BUNDLE_BYTES
  );
}

export interface PackageIdentity {
  readonly projectId: string;
  readonly requestKey: string;
  readonly contentDigest: string;
}
export interface PackageSummary extends PackageIdentity {
  readonly title: string;
  readonly media: {
    readonly embedded: number;
    readonly missing: number;
    readonly verifiedBytes: number;
  };
  readonly documents: {
    readonly compositions: number;
    readonly assets: number;
    readonly graph: boolean;
    readonly artifacts: boolean;
    readonly lookInstances: number;
  };
}
/** Main/worker only; never forwarded to the renderer. */
type SelectionStamp = NativePackageSelectionStamp;
export type WorkerPackagePrepared = PackageSummary & {
  readonly version: 1;
  readonly kind: 'prepared';
  readonly stamp: SelectionStamp;
};
export type PackageConfirmed = PackageSummary & {
  readonly version: 1;
  readonly kind: 'confirmed';
  readonly revision: string;
  readonly baseRevision: null;
  readonly replayed: boolean;
  readonly cleanupWarning?: true;
};
export type PackageRefused = {
  readonly version: 1;
  readonly kind: 'refused';
  readonly code: string;
};
export type PackagePending = PackageIdentity & {
  readonly version: 1;
  readonly kind: 'pending';
  readonly code: string;
  readonly cleanupWarning?: true;
};
export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
export const packageId = (value: unknown): value is string =>
  typeof value === 'string' && PACKAGE_ID.test(value);
export const packageDigest = (value: unknown): value is string =>
  typeof value === 'string' && PACKAGE_DIGEST.test(value);
export const sameIdentity = (a: PackageIdentity, b: PackageIdentity): boolean =>
  a.projectId === b.projectId &&
  a.requestKey === b.requestKey &&
  a.contentDigest === b.contentDigest;
export const refused = (code: string): PackageRefused => ({ version: 1, kind: 'refused', code });
export const pending = (
  id: PackageIdentity,
  code: string,
  cleanupWarning?: true,
): PackagePending => ({
  version: 1,
  kind: 'pending',
  projectId: id.projectId,
  requestKey: id.requestKey,
  contentDigest: id.contentDigest,
  code,
  ...(cleanupWarning === true ? { cleanupWarning: true } : {}),
});
export function isSelectionStamp(value: unknown): value is SelectionStamp {
  return (
    record(value) &&
    exactKeys(value, ['canonicalPath', 'dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) &&
    typeof value.canonicalPath === 'string' &&
    isAbsolute(value.canonicalPath) &&
    value.canonicalPath.length <= 32767 &&
    ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(
      (key) => typeof value[key] === 'string' && /^-?[0-9]{1,32}$/u.test(value[key] as string),
    )
  );
}
function safeError(error: unknown): string {
  return error instanceof ProjectPackageInspectionError ||
    error instanceof ProjectPackageUnpackError
    ? error.code
    : 'PROJECT_PACKAGE_FILE_UNAVAILABLE';
}
function pathAllowed(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length <= 32767 && isAbsolute(value) && !value.includes('\0')
  );
}
/** Worker-only. Native main supplies the chooser-selected path, not the renderer.
 * Preparation never registers a project or writes original media. */
export function prepareSelectedFolderPackage(
  request: ProjectFolderWorkerRequest,
): WorkerPackagePrepared | PackageRefused {
  const p = request.payload;
  if (
    !record(p) ||
    !exactKeys(
      p,
      Object.hasOwn(p, 'expectedPackageDigest')
        ? ['path', 'requestKey', 'expectedPackageDigest']
        : ['path', 'requestKey'],
    ) ||
    !packageId(request.projectId) ||
    !packageId(p.requestKey) ||
    !pathAllowed(p.path) ||
    (Object.hasOwn(p, 'expectedPackageDigest') && !packageDigest(p.expectedPackageDigest))
  )
    return refused('INVALID_REQUEST');
  try {
    const selected = readVerifiedSelectedProjectPackageFile(p.path);
    const plan = prepareFolderProjectPackage(selected.verified, {
      projectId: request.projectId,
      requestKey: p.requestKey,
      apply: false,
      ...(typeof p.expectedPackageDigest === 'string'
        ? { expectedPackageDigest: p.expectedPackageDigest }
        : {}),
    });
    if (exceedsDesktopAdoptionLimit(plan)) return refused(DESKTOP_PACKAGE_ADOPTION_LIMIT_CODE);
    return {
      ...plan.base,
      version: 1,
      kind: 'prepared',
      requestKey: p.requestKey,
      title: plan.title,
      stamp: selected.stamp,
    };
  } catch (error) {
    return refused(safeError(error));
  }
}
/** Worker-private one-slot verification. No project writes happen before
 * the separate, explicitly admitted publication operation. */
export function createFolderPackagePublication(config: {
  readonly projectsRoot: string;
  readonly catalogPath: string;
}) {
  type Plan = ReturnType<typeof prepareFolderProjectPackage>;
  type Staged = {
    readonly id: PackageIdentity;
    readonly plan: Plan;
    readonly token: string;
    readonly expires: number;
  };
  let staged: Staged | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    staged = undefined;
  };
  const verify = (request: ProjectFolderWorkerRequest): unknown => {
    clear();
    const p = request.payload;
    if (
      !record(p) ||
      !exactKeys(p, ['path', 'requestKey', 'contentDigest', 'stamp']) ||
      !packageId(request.projectId) ||
      !packageId(p.requestKey) ||
      !pathAllowed(p.path) ||
      !packageDigest(p.contentDigest) ||
      !isSelectionStamp(p.stamp)
    )
      return refused('INVALID_REQUEST');
    const id = {
      projectId: request.projectId,
      requestKey: p.requestKey,
      contentDigest: p.contentDigest,
    };
    try {
      const selected = readVerifiedSelectedProjectPackageFile(p.path, p.stamp);
      const plan = prepareFolderProjectPackage(selected.verified, {
        projectId: id.projectId,
        requestKey: id.requestKey,
        apply: true,
        expectedPackageDigest: id.contentDigest,
      });
      if (exceedsDesktopAdoptionLimit(plan)) return refused(DESKTOP_PACKAGE_ADOPTION_LIMIT_CODE);
      const token = randomBytes(24).toString('hex');
      staged = { id, plan, token, expires: Date.now() + 30_000 };
      // Release stale memory even if the main verification wait was canceled.
      timer = setTimeout(clear, 30_000);
      timer.unref();
      return {
        ...plan.base,
        ...id,
        version: 1,
        kind: 'verified',
        title: plan.title,
        stageToken: token,
      };
    } catch (error) {
      return refused(safeError(error));
    }
  };

  const publish = async (
    request: ProjectFolderWorkerRequest,
  ): Promise<PackageConfirmed | PackageRefused | PackagePending> => {
    const p = request.payload;
    if (
      !record(p) ||
      !exactKeys(p, ['requestKey', 'contentDigest', 'stageToken']) ||
      !packageId(request.projectId) ||
      !packageId(p.requestKey) ||
      !packageDigest(p.contentDigest) ||
      typeof p.stageToken !== 'string' ||
      !/^[a-f0-9]{48}$/u.test(p.stageToken)
    )
      return refused('INVALID_REQUEST');
    const id = {
      projectId: request.projectId,
      requestKey: p.requestKey,
      contentDigest: p.contentDigest,
    };
    const selected = staged;
    if (
      selected === undefined ||
      selected.token !== p.stageToken ||
      !sameIdentity(selected.id, id) ||
      Date.now() >= selected.expires
    )
      return refused('PACKAGE_VERIFICATION_UNAVAILABLE');
    // Consume before awaiting any destination work. A second publish cannot
    // reuse a stage token. Native durable replay requires fresh verification.
    const plan = selected.plan;
    clear();
    let canonicalProjectsRoot: string;
    try {
      const root = resolve(config.projectsRoot);
      const parent = dirname(root);
      let canonicalParent: string;
      try {
        canonicalParent = resolveNonSymlinkRealPath(parent);
      } catch {
        return refused('PROJECT_ROOT_UNSAFE');
      }
      const rootTarget =
        parent === root
          ? canonicalParent
          : resolve(canonicalParent, root.slice(parent.length).replace(/^[\\/]+/u, ''));
      try {
        await mkdir(rootTarget);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
          return refused('PROJECT_ROOT_UNAVAILABLE');
      }
      const rootInfo = await lstat(rootTarget);
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink())
        return refused('PROJECT_ROOT_UNSAFE');
      try {
        canonicalProjectsRoot = resolveNonSymlinkRealPath(rootTarget);
      } catch {
        return refused('PROJECT_ROOT_UNSAFE');
      }
    } catch {
      return refused('PROJECT_ROOT_UNAVAILABLE');
    }
    // From this point even a thrown error may have left an intent or a committed head.
    try {
      const result = await createFolderProject({
        catalogPath: config.catalogPath,
        projectsRoot: canonicalProjectsRoot,
        title: plan.title,
        commit: plan.commit,
        originals: plan.originals,
      });
      if (!result.ok && result.reservationConflict === true && result.cleanupWarning !== true)
        return refused('PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT');
      if (!result.ok)
        return pending(
          id,
          result.reservationConflict === true
            ? 'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT'
            : 'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED',
          result.cleanupWarning,
        );
      if (
        result.value.projectId !== id.projectId ||
        typeof result.value.revision !== 'string' ||
        !result.value.revision ||
        result.value.revision.length > 256 ||
        typeof result.value.replayed !== 'boolean'
      )
        return pending(id, 'INVALID_CREATION_RECEIPT');
      return {
        ...plan.base,
        ...id,
        version: 1,
        kind: 'confirmed',
        title: plan.title,
        revision: result.value.revision,
        baseRevision: null,
        replayed: result.value.replayed,
        ...(result.cleanupWarning === true ? { cleanupWarning: true } : {}),
      };
    } catch {
      return pending(id, 'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED');
    }
  };
  return { verify, publish, clear };
}
