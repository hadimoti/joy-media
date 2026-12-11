import type { AssetRecordV1 } from '@joy-media/project-schema';
import { sha256OfBlob } from './blob-sha256.js';
import { assetMediaMimeType } from './asset-mime-type.js';
import type { OriginalAssetDescriptor } from './opfs-original-asset-cache.js';
import { recordIntegrityClaim } from './integrity-claim.js';
import { isUnresolvedImportedOriginal } from './media-identity.js';

/** What a conditional write checks once it holds the lock, just before it writes. */
export interface PutIfAbsentOptions {
  /** False when the caller no longer wants the write; nothing is written and false is returned. */
  readonly stillWanted?: () => boolean;
}

/** The cache surface relink needs: a read to detect missing media, and a verified write. */
export interface RelinkCache {
  get(assetId: string): Promise<Blob | undefined>;
  put(descriptor: OriginalAssetDescriptor, file: Blob): Promise<void>;
  /**
   * Writes only when no file is stored under the id, under the cross-window lock; false when a file
   * is already there or no such lock exists. Recovery writes use it so no stored file is replaced.
   */
  putIfAbsent?(
    descriptor: OriginalAssetDescriptor,
    file: Blob,
    options?: PutIfAbsentOptions,
  ): Promise<boolean>;
  /**
   * False when the cache cannot be read at all (no OPFS), so an absent file is not the same as a
   * file that is missing. A cache without this method is taken to be readable.
   */
  isAvailable?(): boolean;
  /**
   * False when no lock shared across windows exists, so `putIfAbsent` refuses every write. A cache
   * without this method is taken to have one (its refusals then mean a file is already stored).
   */
  hasSharedLock?(): boolean;
  /**
   * True when `putIfAbsent` honours `stillWanted` atomically: one lock per id shared across
   * windows, a staged write committed only at its fence, and cleanup only under that lock. A
   * guarded relink is refused on a cache without it.
   */
  supportsGuardedWrite?(): boolean;
  /** Removes one cached original. A cache without this method keeps what it was given. */
  remove?(assetId: string): Promise<void>;
}

/** True unless the cache says it cannot be read. */
export function isCacheReadable(cache: RelinkCache): boolean {
  return cache.isAvailable?.() ?? true;
}

/**
 * The checksum a record can be verified against, in lowercase hex, and its byte length when it
 * states one. The checksum is required; the size is checked only when stated.
 */
export interface RecordedIntegrity {
  readonly sha256: string;
  readonly bytes?: number;
}

/**
 * What a record says its original is, or undefined when it cannot be verified: no checksum, or a
 * checksum or size that is malformed (see integrity-claim). Hex digits are compared in lowercase,
 * which is how every digest here is written and how the cache stores them, so a record written in
 * uppercase still matches. An unresolved imported identity is never treated as a recorded original.
 */
export function recordedIntegrity(record: AssetRecordV1): RecordedIntegrity | undefined {
  if (isUnresolvedImportedOriginal(record.id, record)) return undefined;
  const claim = recordIntegrityClaim(record.sha256, record.bytes);
  if (claim.malformed === true || claim.sha256 === undefined) return undefined;
  return claim.bytes === undefined
    ? { sha256: claim.sha256 }
    : { sha256: claim.sha256, bytes: claim.bytes };
}

export type ReplacementVerdict =
  | { readonly ok: true; readonly cleanupWarning?: true }
  | {
      readonly ok: false;
      readonly reason:
        | 'folder-recovery-unavailable'
        | 'folder-restore-unconfirmed'
        | 'cancelled'
        | 'missing-integrity'
        | 'unresolved-import'
        | 'size-mismatch'
        | 'hash-mismatch'
        | 'occupied'
        | 'no-shared-lock'
        | 'read-failed'
        | 'write-failed'
        /** The row was out of date before anything was read: the project changed since listing. */
        | 'stale-entry'
        /** The project or the record changed while the file was checked or stored. */
        | 'stale'
        /**
         * The verified file was stored, then the project changed after the write was committed
         * and its lock released. The stored file matches the media as it was listed, and is kept:
         * nothing is removed outside the lock, since a later writer may own the id by then.
         */
        | 'stale-kept'
        /** The cache cannot write conditionally and atomically, so a guarded relink stores nothing. */
        | 'no-atomic-write';
    };

/**
 * A replacement file is accepted only when it matches the hash recorded for the original, and its
 * byte length when the record states one. A record without that metadata cannot be verified,
 * so it is refused rather than trusted. The file is hashed in slices, never as
 * one whole buffer.
 */
export async function verifyReplacementMedia(
  record: AssetRecordV1,
  file: Blob,
  signal?: AbortSignal,
): Promise<ReplacementVerdict> {
  if (isUnresolvedImportedOriginal(record.id, record))
    return { ok: false, reason: 'unresolved-import' };
  const recorded = recordedIntegrity(record);
  if (recorded === undefined) return { ok: false, reason: 'missing-integrity' };
  if (recorded.bytes !== undefined && file.size !== recorded.bytes)
    return { ok: false, reason: 'size-mismatch' };
  if ((await sha256OfBlob(file, signal === undefined ? {} : { signal })) !== recorded.sha256)
    return { ok: false, reason: 'hash-mismatch' };
  return { ok: true };
}

/**
 * True when this browser profile holds no original for the asset. A cache that cannot be read
 * does not know, so it never reports media as missing.
 */
export async function isMediaMissing(cache: RelinkCache, assetId: string): Promise<boolean> {
  if (!isCacheReadable(cache)) return false;
  return (await cache.get(assetId)) === undefined;
}

export const RELINK_REFUSAL_MESSAGES: Readonly<
  Record<Exclude<ReplacementVerdict, { ok: true }>['reason'], string>
> = {
  'unresolved-import':
    'This imported media has no verified original identity. Use “Use different file” to choose a replacement.',
  'folder-restore-unconfirmed':
    'Folder restoration could not be confirmed. Refresh the missing-media list and retry the same original if needed.',
  cancelled: 'Restore cancelled before publication.',
  'folder-recovery-unavailable':
    'Restoring a saved folder original is not supported by this preview route. Nothing was stored.',
  'missing-integrity':
    'This media has no recorded checksum, so the replacement cannot be verified.',
  'size-mismatch':
    'The chosen file has a different size from the original. Choose the original file.',
  'hash-mismatch':
    'The chosen file does not match the original checksum. Choose the original file.',
  occupied:
    'A different file is already stored for this media and is kept. Use a different file to add yours as new media.',
  'no-shared-lock':
    'This browser cannot lock its media storage across windows, so nothing was stored. Try a current browser or the desktop app.',
  'read-failed': 'A file could not be read, so nothing was stored.',
  'write-failed': 'The media storage could not be written, so nothing was stored.',
  'stale-entry':
    'The project changed after this list was shown, so nothing was stored. The list was refreshed; try again.',
  stale:
    'The project changed while the file was checked or stored, so nothing was kept. The list was refreshed; try again.',
  'stale-kept':
    'The file was stored, but the project changed meanwhile. The stored file matches this media as it was listed and is kept. The list was refreshed; check it again.',
  'no-atomic-write':
    'This media storage cannot store a file safely while the project may change, so nothing was stored. Try a current browser or the desktop app.',
};

/**
 * Verifies a replacement against the record and, only then, writes it through the
 * cache. The cache re-checks the hash and size on write. A file already stored under the id is
 * never replaced: when it is already this original nothing is written, otherwise it is kept and the
 * relink is refused as `occupied`.
 */
export async function relinkMissingMedia(
  cache: RelinkCache,
  record: AssetRecordV1,
  file: Blob,
  /**
   * Checked after the file is verified, again inside the cache lock just before the write, and
   * when a write is refused: once false, nothing is written and the relink is `stale`. The cache
   * checks it again at its commit point, under the same lock as any cleanup (see
   * OpfsOriginalAssetCache.putIfAbsent); a cache that cannot do that is refused (`no-atomic-write`).
   */
  guard?: {
    readonly stillWanted: () => boolean;
  },
): Promise<ReplacementVerdict> {
  let verdict: ReplacementVerdict;
  try {
    verdict = await verifyReplacementMedia(record, file);
  } catch {
    return { ok: false, reason: 'read-failed' };
  }
  if (!verdict.ok) return verdict;
  // After hashing, nothing is written yet.
  if (guard !== undefined && !guard.stillWanted()) return { ok: false, reason: 'stale' };
  const recorded = recordedIntegrity(record)!;
  const descriptor = {
    assetId: record.id,
    sha256: recorded.sha256,
    // A record without a size is verified by checksum; the cache records the verified file's size.
    bytes: recorded.bytes ?? file.size,
    mimeType: assetMediaMimeType(record.kind, [record.descriptor?.mimeType, file.type]),
  };
  // A guarded relink writes only through an atomic conditional write; never a plain put.
  if (
    guard !== undefined &&
    (cache.putIfAbsent === undefined || cache.supportsGuardedWrite?.() !== true)
  )
    return {
      ok: false,
      reason: cache.hasSharedLock?.() === false ? 'no-shared-lock' : 'no-atomic-write',
    };
  if (cache.putIfAbsent === undefined) {
    try {
      await cache.put(descriptor, file);
    } catch {
      return { ok: false, reason: 'write-failed' };
    }
    return verdict;
  }
  // Without a lock shared across windows no write can be safe, so nothing is attempted.
  if (cache.hasSharedLock?.() === false) return { ok: false, reason: 'no-shared-lock' };
  let written: boolean;
  try {
    written = await cache.putIfAbsent(
      descriptor,
      file,
      guard === undefined ? undefined : { stillWanted: guard.stillWanted },
    );
  } catch {
    return { ok: false, reason: 'write-failed' };
  }
  if (written) {
    return verdict;
  }
  // Refused inside the lock because the project changed: nothing was written or claimed.
  if (guard !== undefined && !guard.stillWanted()) return { ok: false, reason: 'stale' };
  let stored: Blob | undefined;
  try {
    stored = await cache.get(record.id);
  } catch {
    return { ok: false, reason: 'read-failed' };
  }
  // A refused write with nothing stored can only be a missing cross-window lock.
  if (stored === undefined) return { ok: false, reason: 'no-shared-lock' };
  try {
    return (await verifyReplacementMedia(record, stored)).ok
      ? verdict
      : { ok: false, reason: 'occupied' };
  } catch {
    return { ok: false, reason: 'read-failed' };
  }
}
