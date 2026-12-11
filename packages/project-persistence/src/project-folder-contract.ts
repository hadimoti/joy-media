/** Desktop folder storage contract. Only closed folders are portable. */
export type FolderErrorCode =
  | 'invalid-input'
  | 'exists'
  | 'missing'
  | 'wrong-project'
  | 'damaged'
  | 'busy'
  | 'changed'
  | 'unsafe-path'
  | 'read-only'
  | 'closed'
  | 'unsupported'
  | 'recovery'
  | 'io';

export interface FolderRecovery {
  readonly path: string;
  readonly projectId: string;
  readonly operationId: string;
  readonly action: string;
}

export type FolderResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: FolderErrorCode;
      readonly message: string;
      readonly recovery?: FolderRecovery;
    };

export interface ProjectFolderHandle {
  readonly root: string;
  readonly projectId: string;
  readonly databasePath: string;
  readonly mode: 'read-only' | 'write';
  readonly closed: boolean;
  close(): Promise<void>;
}

export interface FolderAsset {
  readonly id: string;
  readonly kind: string;
  readonly displayName: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly relativePath: string;
  /** Optional durable admitted media subtype for a verified import. */
  readonly mimeType?: string;
}

export interface FolderAssetSource {
  readonly id: string;
  readonly kind: string;
  readonly displayName: string;
  readonly path: string;
  readonly expectedSha256?: string;
  readonly expectedBytes?: number;
  readonly mimeType?: string;
}

export interface FolderAssetQuery {
  readonly id: string;
  readonly kind?: string;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly mimeType?: string;
}

export const MAX_FOLDER_ORIGINAL_BYTES = 5 * 1024 * 1024 * 1024;

export function folderError(
  code: FolderErrorCode,
  message: string,
  recovery?: FolderRecovery,
): FolderResult<never> {
  return { ok: false, code, message, ...(recovery ? { recovery } : {}) };
}
