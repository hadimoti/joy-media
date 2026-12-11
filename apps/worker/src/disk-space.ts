import { statfsSync } from 'node:fs';

/** Typed low-disk-space error surfaced cleanly to WorkerDaemon and JobOrchestrator. */
export class ExportDiskSpaceError extends Error {
  readonly code = 'ENOSPC' as const;

  constructor(message = 'ENOSPC: insufficient disk space during export staging', cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ExportDiskSpaceError';
  }
}

export function isDiskSpaceError(error: unknown): boolean {
  if (error instanceof ExportDiskSpaceError) return true;
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as {
    code?: unknown;
    errcode?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  const code = typeof candidate.code === 'string' ? candidate.code.toUpperCase() : '';
  if (code === 'ENOSPC' || code === 'EDQUOT') return true;
  if (candidate.errcode === 13) return true;
  const msg = typeof candidate.message === 'string' ? candidate.message.toLowerCase() : '';
  if (
    /\b(enospc|no space left on device|no space left|disk full|insufficient disk space)\b/u.test(
      msg,
    )
  ) {
    return true;
  }
  return (
    candidate.cause !== undefined && candidate.cause !== error && isDiskSpaceError(candidate.cause)
  );
}

export function classifyExportDiskSpaceError(error: unknown): Error {
  if (error instanceof ExportDiskSpaceError) return error;
  if (isDiskSpaceError(error)) {
    return new ExportDiskSpaceError('ENOSPC: insufficient disk space during export staging', error);
  }
  return error instanceof Error ? error : new Error(String(error));
}

export function assertExportDiskHeadroom(
  directory: string,
  minFreeBytes: number,
  statFs: typeof statfsSync = statfsSync,
): void {
  if (!Number.isFinite(minFreeBytes) || minFreeBytes < 0) {
    throw new RangeError('minFreeBytes must be a non-negative finite number');
  }
  if (minFreeBytes === 0) return;
  const info = statFs(directory, { bigint: true });
  const freeBytes = info.bsize * info.bavail;
  if (freeBytes < BigInt(Math.ceil(minFreeBytes))) {
    throw new ExportDiskSpaceError(
      `ENOSPC: insufficient disk space in ${directory} (available=${freeBytes.toString()} bytes, required=${Math.ceil(minFreeBytes)} bytes)`,
    );
  }
}
