/**
 * Private parent/worker envelope. It is not an authorization decision: the worker
 * must validate the operation-specific payload and bind the project ID to a
 * trusted host-side locator before touching disk.
 */
export const PROJECT_FOLDER_OPERATIONS = [
  'create',
  'folder.register-selected',
  'duplicate',
  'package.prepare',
  'package.verify',
  'package.publish',
  'head.read',
  'media.preview',
  'media.export.original',
  'media.export.original.access',
  'media.export.original.live',
  'media.export.original.release',
  'media.proxy',
  'media.proxy.start',
  'media.proxy.status',
  'media.proxy.cancel',
  'media.proxy.release',
  'media.proxy.dispose',
  'font.read',
  'media.preview.access',
  'media.preview.release',
  'media.restore-original',
  'media.recovery',
  'media.import.inspect',
  'media.import-local-file',
  'media.import-replacement',
  'head.inspect',
  'joy-code.project-session',
  'head.commit',
  'head.commit-with-undo',
  'command.binding',
  'command.apply',
  'command.undo',
  'command.redo',
  'prepared-color.inspect',
  'prepared-color.apply',
  'prepared-color.cancel',
  'prepared-color.receipt',
  'prepared-color.forget',
  'head.receipt',
  'head.retire',
  'head.purge',
  'document.read',
  'document.write',
  'lifecycle.read',
  'lifecycle.transition',
  'paired-edit.offer',
  'paired-edit.revoke',
  'folder.trash',
  'folder.restore',
  'folder.delete-permanently',
  'library.rebuild-index',
  'media.relink-fingerprint',
  'versions.create',
  'versions.list',
  'versions.restore',
  'close',
  'shutdown',
] as const;

export type ProjectFolderOperation = (typeof PROJECT_FOLDER_OPERATIONS)[number];

/** Stable storage failure, carrying no host path or unsanitized exception text. */
export class ProjectFolderServiceError extends Error {
  constructor(readonly code: string) {
    super('Project folder operation failed: ' + code);
    this.name = 'ProjectFolderServiceError';
  }
}

export interface ProjectFolderWorkerRequest {
  readonly version: 1;
  readonly requestId: string;
  readonly projectId: string;
  readonly operation: ProjectFolderOperation;
  /** Domain payload is checked again for the selected operation by the worker. */
  readonly payload: unknown;
}

export type ProjectFolderWorkerResponse =
  | { readonly version: 1; readonly requestId: string; readonly ok: true; readonly value: unknown }
  | {
      readonly version: 1;
      readonly requestId: string;
      readonly ok: false;
      readonly code: string;
      readonly currentRevision?: string | null;
      readonly failures?: ReadonlyArray<{
        readonly projectId?: string;
        readonly phase: 'head' | 'folder' | 'catalog';
      }>;
    };

const MAX_ENVELOPE_BYTES = 32 * 1024 * 1024;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const OPERATIONS = new Set<string>(PROJECT_FOLDER_OPERATIONS);

/** Validate the envelope before dispatch; payload validity is operation-specific. */
export function isProjectFolderWorkerRequest(value: unknown): value is ProjectFolderWorkerRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 5 ||
    !['version', 'requestId', 'projectId', 'operation', 'payload'].every((key) =>
      keys.includes(key),
    ) ||
    record.version !== 1 ||
    typeof record.requestId !== 'string' ||
    !ID.test(record.requestId) ||
    typeof record.projectId !== 'string' ||
    !ID.test(record.projectId) ||
    typeof record.operation !== 'string' ||
    !OPERATIONS.has(record.operation)
  )
    return false;
  try {
    const serialized = JSON.stringify(value);
    return (
      typeof serialized === 'string' && Buffer.byteLength(serialized, 'utf8') <= MAX_ENVELOPE_BYTES
    );
  } catch {
    return false;
  }
}
