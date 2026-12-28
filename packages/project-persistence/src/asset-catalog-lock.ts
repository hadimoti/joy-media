import { randomUUID } from 'node:crypto';
import { open, readFile, stat, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

export const ASSET_CATALOG_LOCK_WAIT_MS = 10_000;
export const ASSET_CATALOG_LOCK_POLL_MS = 100;
export const ASSET_CATALOG_STALE_LOCK_MS = 60_000;

export interface AcquireAssetCatalogLockOptions {
  readonly lockPath: string;
  readonly lockWaitMs: number;
  readonly ownerToken: string;
  readonly onAcquired: () => void;
  readonly writeOwnerToken: (handle: FileHandle, token: string) => Promise<void>;
  /** Optional path-identity guard for callers whose lock directory may change. */
  readonly verifyBeforeMutation?: () => Promise<void>;
}

/** PID-bearing token lets peers distinguish a stalled owner from a killed one. */
export function createAssetCatalogLockToken(): string {
  return `joy-media-catalog-lock-v1:${process.pid}:${randomUUID()}`;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function knownOwnerPid(lockToken: Buffer): number | undefined {
  const match =
    /^joy-media-catalog-lock-v1:(\d+):[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(
      lockToken.toString('utf8'),
    );
  if (match === null) return undefined;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

export function isLocalProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Permission and unexpected errors are treated conservatively as a live owner.
    return isErrno(error, 'ESRCH') ? false : true;
  }
}

function lockIsReclaimable(lockToken: Buffer, modifiedAtMs: number, now: number): boolean {
  if (now - modifiedAtMs <= ASSET_CATALOG_STALE_LOCK_MS) return false;
  const ownerPid = knownOwnerPid(lockToken);
  // Raw UUID tokens are the legacy format. Unknown/partial stale tokens retain the
  // established age-based fallback; current tokens require a demonstrably dead PID.
  return ownerPid === undefined || !isLocalProcessAlive(ownerPid);
}

/** Shared Desktop/CLI lock acquisition, including conservative stale-owner recovery. */
export async function acquireAssetCatalogLock(
  options: AcquireAssetCatalogLockOptions,
): Promise<boolean> {
  const startedAt = Date.now();
  while (true) {
    if (options.verifyBeforeMutation !== undefined) await options.verifyBeforeMutation();
    let handle: FileHandle | undefined;
    try {
      handle = await open(options.lockPath, 'wx');
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) throw error;
      try {
        const lockContent = await readFile(options.lockPath);
        const lockStat = await stat(options.lockPath);
        if (lockIsReclaimable(lockContent, lockStat.mtimeMs, Date.now())) {
          const currentContent = await readFile(options.lockPath);
          const currentStat = await stat(options.lockPath);
          if (currentStat.mtimeMs === lockStat.mtimeMs && currentContent.equals(lockContent)) {
            // Rechecking narrows replacement races; atomic unlink/claim is out of scope.
            if (options.verifyBeforeMutation !== undefined) await options.verifyBeforeMutation();
            await unlink(options.lockPath);
          }
          continue;
        }
      } catch (statError) {
        if (isErrno(statError, 'ENOENT')) continue;
        // On Windows NTFS, inspecting a lock file being opened, held, or removed
        // by a peer process can transiently raise EPERM/EACCES/EBUSY.
        if (
          !isErrno(statError, 'EPERM') &&
          !isErrno(statError, 'EACCES') &&
          !isErrno(statError, 'EBUSY')
        ) {
          throw statError;
        }
      }
      const elapsed = Date.now() - startedAt;
      if (elapsed >= options.lockWaitMs) return false;
      await new Promise((resolvePromise) =>
        setTimeout(
          resolvePromise,
          Math.min(ASSET_CATALOG_LOCK_POLL_MS, Math.max(1, options.lockWaitMs - elapsed)),
        ),
      );
      continue;
    }
    options.onAcquired();
    try {
      if (options.verifyBeforeMutation !== undefined) await options.verifyBeforeMutation();
      await options.writeOwnerToken(handle, options.ownerToken);
    } finally {
      await handle.close();
    }
    return true;
  }
}
