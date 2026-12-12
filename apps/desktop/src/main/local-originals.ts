import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, readdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  unlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { LocalAsset, LocalAssetRegistration } from '../store/local-assets.js';

export interface LocalAssetLookup {
  get(assetId: string): LocalAsset | undefined;
  markStored(assetId: string, storedPath: string): boolean;
  registerStored(asset: LocalAssetRegistration, storedPath: string): boolean;
  remove?(assetId: string): boolean;
  hasStoredReference?(storedPath: string, excludingAssetId?: string | ReadonlySet<string>): boolean;
}

/** Largest original the editor may upload for a local render. */
export const MAX_LOCAL_ORIGINAL_BYTES = 5 * 1024 * 1024 * 1024;

/** Largest piece of an original that one chunked upload message may carry. */
export const MAX_ORIGINAL_CHUNK_BYTES = 16 * 1024 * 1024;

export type StoreOriginalResult =
  { readonly ok: true } | { readonly ok: false; readonly error: string };

export interface LocalOriginalWriter {
  storeOriginal(assetId: string, bytes: Uint8Array): Promise<StoreOriginalResult>;
  /** Stage and verify bytes before atomically publishing the registration. */
  storeRegisteredOriginal?(
    asset: LocalAssetRegistration,
    bytes: Uint8Array,
  ): Promise<StoreOriginalResult>;
  /** Starts a staged copy before its content hash and final asset ID are known. */
  beginOriginalUpload(uploadId: string, expectedBytes: number): Promise<StoreOriginalResult>;
  /**
   * Writes the next piece of a chunked upload. `offset` must equal the bytes already written, and
   * offset 0 starts a new upload, replacing any unfinished one.
   */
  appendOriginalChunk(
    assetId: string,
    offset: number,
    bytes: Uint8Array,
  ): Promise<StoreOriginalResult>;
  /** Checks a finished upload against its registration and commits it under its checksum. */
  finishOriginalUpload(uploadId: string, assetId?: string): Promise<StoreOriginalResult>;
  /** Verifies a finished upload against its registration while keeping new bytes staged until commit. */
  stageProjectOriginalUpload?(uploadId: string, assetId?: string): Promise<StoreOriginalResult>;
  /** Publishes a staged upload under its checksum, or accepts an already-finished checksum blob. */
  commitOriginalUpload(uploadId: string): Promise<StoreOriginalResult> | void;
  /** Rolls back a committed checksum blob only if this session created it from absent and no live asset references it. */
  rollbackCommittedOriginalUpload?(
    assetId: string,
    options?: { readonly retireAssetRegistration?: boolean },
  ): Promise<void>;
  /** Verifies under checksum serialization that a stored original exists as a regular file with matching size and digest. */
  verifyStoredOriginal?(asset: {
    readonly storedPath?: string | undefined;
    readonly sha256: string;
    readonly bytes: number;
  }): Promise<boolean>;
  /** Drops unfinished or staged bytes without deleting a committed checksum blob another asset may share. */
  abortOriginalUpload(uploadId: string): Promise<void>;
  /** Drops every unfinished or staged chunked upload and its temporary file. Called when the app quits. */
  abortAllOriginalUploads(): Promise<void>;
}

/** The message the renderer gets when a write fails. It never carries a file path. */
const STORE_FAILED = 'Original could not be stored';

/** An upload that is still being written in pieces, before it is checked and committed. */
interface PartialUpload {
  readonly path: string;
  readonly handle: FileHandle;
  readonly expectedBytes: number;
  written: number;
  handleClosed: boolean;
  failedVerification?: boolean;
}

/** A verified upload kept in transaction-owned staging until its import batch commits. */
interface StagedUpload {
  readonly path: string;
  readonly assetId: string;
  readonly sha256: string;
  readonly bytes: number;
}

interface PlacedFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface TrackedPlacedTarget {
  readonly target: string;
  readonly sha256: string;
  readonly placedIdentity?: PlacedFileIdentity | undefined;
}

/**
 * Writes an uploaded original to `directory`, named by its checksum, after checking it against the
 * registration. A write goes to a temporary name first, so a crash never leaves a half file under
 * the final name. A filesystem error gets the fixed message above, because the Node error text
 * carries the full path.
 *
 * A chunked upload is written piece by piece to its own temporary name, and only the finished file
 * is checked and committed, so no piece has to hold the whole original.
 */
export function createLocalOriginalWriter(options: {
  readonly directory: string;
  readonly assets: LocalAssetLookup;
  readonly unlinkFile?: typeof unlink;
  readonly renameFile?: typeof rename;
  readonly openFile?: typeof open;
  readonly lstatFile?: typeof lstat;
}): LocalOriginalWriter {
  const removeFile = options.unlinkFile ?? unlink;
  const moveFile = options.renameFile ?? rename;
  const openForRead = options.openFile ?? open;
  const statFile = options.lstatFile ?? lstat;
  const uploads = new Map<string, PartialUpload>();
  const stagedUploads = new Map<string, StagedUpload>();
  const newlyPublishedTargets = new Map<string, TrackedPlacedTarget>();
  const committedAssetTargets = new Map<string, TrackedPlacedTarget>();
  const sessionCreatedTargets = new Set<string>();
  const sessionCreatedTargetIdentities = new Map<string, PlacedFileIdentity>();
  const publishedTargetRefs = new Map<string, Set<string>>();
  const assetPublishedTarget = new Map<string, TrackedPlacedTarget>();
  const pendingRollbackAssets = new Set<string>();
  const pendingFailedPlacements = new Set<string>();
  const uploadFailedPlacementAsset = new Map<string, string>();
  const uploadToAssetAlias = new Map<string, string>();
  const pendingQuarantinePaths = new Map<
    string,
    { readonly path: string; readonly dev: bigint; readonly ino: bigint }
  >();
  // The last step queued for each asset, so pieces, finish and abort for one asset never interleave.
  const queues = new Map<string, Promise<unknown>>();
  // Per-checksum serialization across all asset IDs (strict lock hierarchy: inOrder -> inChecksumOrder).
  const checksumQueues = new Map<string, Promise<unknown>>();

  removeStaleUploads(options.directory);

  const recordPublishedTargetRef = (
    assetId: string,
    target: string,
    sha256: string,
    placedIdentity?: PlacedFileIdentity,
  ): void => {
    pendingRollbackAssets.delete(assetId);
    let refs = publishedTargetRefs.get(target);
    if (refs === undefined) {
      refs = new Set<string>();
      publishedTargetRefs.set(target, refs);
    }
    refs.add(assetId);
    assetPublishedTarget.set(assetId, { target, sha256, placedIdentity });
  };

  const releasePublishedTargetRef = (assetId: string): void => {
    const published = assetPublishedTarget.get(assetId);
    assetPublishedTarget.delete(assetId);
    if (published !== undefined) {
      const refs = publishedTargetRefs.get(published.target);
      refs?.delete(assetId);
      if (refs !== undefined && refs.size === 0) {
        publishedTargetRefs.delete(published.target);
      }
    }
  };

  const isTargetReferencedElsewhere = (target: string, excludingAssetId: string): boolean => {
    if (options.assets.hasStoredReference !== undefined) {
      const excluded =
        pendingRollbackAssets.size === 0
          ? excludingAssetId
          : new Set<string>([...pendingRollbackAssets, excludingAssetId]);
      if (options.assets.hasStoredReference(target, excluded)) {
        return true;
      }
    }
    const refs = publishedTargetRefs.get(target);
    if (refs !== undefined) {
      for (const refAssetId of [...refs]) {
        const refAsset = options.assets.get(refAssetId);
        if (refAsset === undefined || refAsset.storedPath !== target) {
          refs.delete(refAssetId);
          if (assetPublishedTarget.get(refAssetId)?.target === target) {
            assetPublishedTarget.delete(refAssetId);
          }
          continue;
        }
        if (refAssetId !== excludingAssetId && !pendingRollbackAssets.has(refAssetId)) {
          return true;
        }
      }
      if (refs.size === 0) {
        publishedTargetRefs.delete(target);
      }
    }
    return false;
  };

  const unlinkIfPresent = async (path: string): Promise<void> => {
    try {
      await removeFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  };

  const preserveForeignQuarantineArtifact = async (
    target: string,
    quarantine: string,
  ): Promise<void> => {
    const preservedPath = `${target}.preserved-foreign-${randomUUID()}.bin`;
    try {
      await moveFile(quarantine, preservedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      // Leave `quarantine` untouched on disk rather than ever unlinking a foreign inode.
    }
  };

  const unlinkPlacedTargetIfMatchingIdentity = async (
    target: string,
    expectedIdentity: PlacedFileIdentity | undefined,
  ): Promise<'unlinked' | 'absent-or-replaced'> => {
    let unlinkedPendingQuarantine = false;
    const pendingQuarantine = pendingQuarantinePaths.get(target);
    if (pendingQuarantine !== undefined) {
      try {
        const qStat = await statFile(pendingQuarantine.path, { bigint: true });
        if (
          qStat.isFile() &&
          !qStat.isSymbolicLink() &&
          qStat.dev === pendingQuarantine.dev &&
          qStat.ino === pendingQuarantine.ino
        ) {
          await unlinkIfPresent(pendingQuarantine.path);
          unlinkedPendingQuarantine = true;
        }
        pendingQuarantinePaths.delete(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          pendingQuarantinePaths.delete(target);
        } else {
          throw error;
        }
      }
    }
    let pre: BigIntStats;
    try {
      pre = await statFile(target, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return unlinkedPendingQuarantine ? 'unlinked' : 'absent-or-replaced';
      }
      throw error;
    }
    if (
      !pre.isFile() ||
      pre.isSymbolicLink() ||
      (expectedIdentity !== undefined &&
        (pre.dev !== expectedIdentity.dev || pre.ino !== expectedIdentity.ino))
    ) {
      return unlinkedPendingQuarantine ? 'unlinked' : 'absent-or-replaced';
    }
    const quarantine = `${target}.${randomUUID()}.rollback-verify.bin`;
    try {
      await moveFile(target, quarantine);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return unlinkedPendingQuarantine ? 'unlinked' : 'absent-or-replaced';
      }
      throw error;
    }
    let moved: BigIntStats;
    try {
      moved = await statFile(quarantine, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return 'absent-or-replaced';
      }
      throw error;
    }
    const expectedDev = expectedIdentity?.dev ?? pre.dev;
    const expectedIno = expectedIdentity?.ino ?? pre.ino;
    if (
      !moved.isFile() ||
      moved.isSymbolicLink() ||
      moved.dev !== expectedDev ||
      moved.ino !== expectedIno
    ) {
      if (!moved.isFile() || moved.isSymbolicLink()) {
        if (!(await pathExistsLstat(target))) {
          await moveFile(quarantine, target).catch(async () => {
            await preserveForeignQuarantineArtifact(target, quarantine);
          });
        } else {
          await preserveForeignQuarantineArtifact(target, quarantine);
        }
        return 'absent-or-replaced';
      }

      let linkedBackToTarget = false;
      try {
        await link(quarantine, target);
        linkedBackToTarget = true;
      } catch (linkError) {
        const code = (linkError as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          try {
            const currentTarget = await statFile(target, { bigint: true });
            if (
              currentTarget.isFile() &&
              !currentTarget.isSymbolicLink() &&
              currentTarget.dev === moved.dev &&
              currentTarget.ino === moved.ino
            ) {
              linkedBackToTarget = true;
            }
          } catch (statError) {
            if ((statError as NodeJS.ErrnoException).code === 'ENOENT') {
              try {
                await link(quarantine, target);
                linkedBackToTarget = true;
              } catch {
                linkedBackToTarget = false;
              }
            }
          }
        } else if (!(await pathExistsLstat(target))) {
          try {
            await moveFile(quarantine, target);
            return 'absent-or-replaced';
          } catch {
            linkedBackToTarget = false;
          }
        }
      }

      if (linkedBackToTarget) {
        // `target` is already linked to `moved`'s foreign inode (`R1`), so removing our
        // temporary `quarantine` alias is linearizable with `R1` being live at `target`.
        await unlink(quarantine).catch(() => {
          // Never fail or destroy data if temporary alias cleanup hits a transient lock.
        });
      } else {
        await preserveForeignQuarantineArtifact(target, quarantine);
      }
      return 'absent-or-replaced';
    }
    try {
      await unlinkIfPresent(quarantine);
      return 'unlinked';
    } catch (unlinkError) {
      const verifiedOwnQuarantine = {
        path: quarantine,
        dev: expectedDev,
        ino: expectedIno,
      } as const;
      try {
        await link(quarantine, target);
        try {
          await unlink(quarantine);
        } catch (cleanupErr) {
          if ((cleanupErr as NodeJS.ErrnoException).code !== 'ENOENT') {
            pendingQuarantinePaths.set(target, verifiedOwnQuarantine);
          }
        }
      } catch (restoreError) {
        const code = (restoreError as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          pendingQuarantinePaths.set(target, verifiedOwnQuarantine);
        } else if (!(await pathExistsLstat(target))) {
          await moveFile(quarantine, target).catch(() => {
            pendingQuarantinePaths.set(target, verifiedOwnQuarantine);
          });
        } else {
          pendingQuarantinePaths.set(target, verifiedOwnQuarantine);
        }
      }
      throw unlinkError;
    }
  };

  const clearFailedPlacementTracking = (assetId: string): void => {
    pendingFailedPlacements.delete(assetId);
    for (const [trackedUploadId, trackedAssetId] of uploadFailedPlacementAsset.entries()) {
      if (trackedAssetId === assetId) {
        uploadFailedPlacementAsset.delete(trackedUploadId);
      }
    }
    for (const [aliasUploadId, aliasAssetId] of uploadToAssetAlias.entries()) {
      if (
        aliasAssetId === assetId &&
        !uploads.has(aliasUploadId) &&
        !stagedUploads.has(aliasUploadId)
      ) {
        uploadToAssetAlias.delete(aliasUploadId);
      }
    }
  };

  const discardUpload = async (assetId: string): Promise<void> => {
    const upload = uploads.get(assetId);
    if (upload === undefined) return;
    if (!upload.handleClosed) {
      await upload.handle.close().catch(() => undefined);
      upload.handleClosed = true;
    }
    await unlinkIfPresent(upload.path);
    uploads.delete(assetId);
  };

  const discardStagedUpload = async (uploadId: string): Promise<void> => {
    const staged = stagedUploads.get(uploadId);
    if (staged === undefined) return;
    await unlinkIfPresent(staged.path);
    stagedUploads.delete(uploadId);
  };

  const verifyFinishedUpload = async (
    uploadId: string,
    assetId: string,
  ): Promise<
    | { readonly ok: true; readonly path: string; readonly sha256: string; readonly bytes: number }
    | { readonly ok: false; readonly error: string }
  > => {
    const asset = options.assets.get(assetId);
    if (asset === undefined) return { ok: false, error: 'Asset is not registered' };
    const upload = uploads.get(uploadId);
    if (upload === undefined || upload.failedVerification === true) {
      return { ok: false, error: 'Original upload is incomplete' };
    }
    const failVerification = async (
      error: string,
    ): Promise<{ readonly ok: false; readonly error: string }> => {
      upload.failedVerification = true;
      try {
        await unlinkIfPresent(upload.path);
        uploads.delete(uploadId);
      } catch {
        // Keep upload in `uploads` so abortOriginalUpload / abortAllOriginalUploads retries unlink.
      }
      return { ok: false, error };
    };
    // Flush the bytes before the file gets its final name, so a crash cannot commit a short file.
    const flushed = upload.handleClosed
      ? false
      : await upload.handle.sync().then(
          () => true,
          () => false,
        );
    if (!upload.handleClosed) {
      await upload.handle.close().catch(() => undefined);
      upload.handleClosed = true;
    }
    if (!flushed) {
      return failVerification(STORE_FAILED);
    }
    if (upload.written !== asset.bytes || upload.expectedBytes !== asset.bytes) {
      return failVerification('Original size does not match its registration');
    }
    const sha256 = await sha256OfFile(upload.path).catch(() => undefined);
    if (sha256 === undefined) {
      return failVerification(STORE_FAILED);
    }
    if (sha256 !== asset.sha256) {
      return failVerification('Original does not match its registered checksum');
    }
    return { ok: true, path: upload.path, sha256, bytes: asset.bytes };
  };

  const ensureSafeOriginalsDirectory = async (): Promise<void> => {
    try {
      const existingDir = await lstat(options.directory);
      if (!existingDir.isDirectory() || existingDir.isSymbolicLink()) {
        throw new Error('unsafe directory');
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    await mkdir(options.directory, { recursive: true });
    const createdDir = await lstat(options.directory);
    if (!createdDir.isDirectory() || createdDir.isSymbolicLink()) {
      throw new Error('unsafe directory');
    }
  };

  const placeVerifiedBlob = async (
    stagedPath: string,
    target: string,
    sha256: string,
    expectedBytes: number,
    onTargetPlaced?: (info: {
      readonly target: string;
      readonly createdFromAbsent: boolean;
      readonly placedIdentity: PlacedFileIdentity;
    }) => void,
  ): Promise<{ readonly createdFromAbsent: boolean }> => {
    await ensureSafeOriginalsDirectory();
    const initial = await inspectCanonicalRegularBlob(
      options.directory,
      sha256,
      expectedBytes,
      openForRead,
    );
    if (initial.kind === 'invalid-directory' || initial.kind === 'changed-during-read') {
      throw new Error('unsafe target directory');
    }
    if (initial.kind === 'valid-regular-blob') {
      await unlinkIfPresent(stagedPath);
      return { createdFromAbsent: false };
    }
    const existedAsRegularFile = initial.kind === 'replace-corrupt-regular';
    if (initial.kind === 'replace-untrusted-link') {
      await unlinkIfPresent(target);
    }
    const stagedStat = await lstat(stagedPath, { bigint: true });
    if (!stagedStat.isFile() || stagedStat.isSymbolicLink()) {
      throw new Error('unsafe staged upload');
    }
    const placedIdentity: PlacedFileIdentity = {
      dev: stagedStat.dev,
      ino: stagedStat.ino,
    };
    let createdFromAbsent = !existedAsRegularFile;
    try {
      await moveFile(stagedPath, target);
      onTargetPlaced?.({ target, createdFromAbsent, placedIdentity });
    } catch (error) {
      const afterMoveFailure = await inspectCanonicalRegularBlob(
        options.directory,
        sha256,
        expectedBytes,
        openForRead,
      );
      if (afterMoveFailure.kind === 'valid-regular-blob') {
        await unlinkIfPresent(stagedPath);
        return { createdFromAbsent: false };
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (existedAsRegularFile && (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES')) {
        await unlinkIfPresent(target);
        createdFromAbsent = false;
        await moveFile(stagedPath, target);
        onTargetPlaced?.({ target, createdFromAbsent: false, placedIdentity });
      } else {
        throw error;
      }
    }
    const verified = await inspectCanonicalRegularBlob(
      options.directory,
      sha256,
      expectedBytes,
      openForRead,
    );
    if (verified.kind !== 'valid-regular-blob') {
      throw new Error('verified target mismatch');
    }
    return { createdFromAbsent };
  };

  /** Must always execute inside `inChecksumOrder(sha256)`. */
  const publishVerifiedUpload = async (
    stagedPath: string,
    assetId: string,
    sha256: string,
    expectedBytes: number,
    publishOptions?: { readonly preserveStagedOnError?: boolean },
  ): Promise<StoreOriginalResult> => {
    const target = join(options.directory, `${sha256}.bin`);
    let targetPlaced = false;
    let createdFromAbsent = false;
    let placedIdentity: PlacedFileIdentity | undefined;
    const recordPlacedOwnership = (placed: {
      readonly target: string;
      readonly createdFromAbsent: boolean;
      readonly placedIdentity: PlacedFileIdentity;
    }): void => {
      targetPlaced = true;
      createdFromAbsent = placed.createdFromAbsent;
      placedIdentity = placed.placedIdentity;
      if (placed.createdFromAbsent) {
        sessionCreatedTargets.add(placed.target);
        sessionCreatedTargetIdentities.set(placed.target, placed.placedIdentity);
        newlyPublishedTargets.set(assetId, {
          target: placed.target,
          sha256,
          placedIdentity: placed.placedIdentity,
        });
      } else {
        if (sessionCreatedTargets.has(placed.target)) {
          sessionCreatedTargetIdentities.set(placed.target, placed.placedIdentity);
        }
        newlyPublishedTargets.delete(assetId);
      }
      committedAssetTargets.set(assetId, {
        target: placed.target,
        sha256,
        placedIdentity: placed.placedIdentity,
      });
      recordPublishedTargetRef(assetId, placed.target, sha256, placed.placedIdentity);
    };
    const rollbackUnmarkedPlacement = async (): Promise<void> => {
      releasePublishedTargetRef(assetId);
      const canDeleteTarget =
        (createdFromAbsent || sessionCreatedTargets.has(target)) &&
        !isTargetReferencedElsewhere(target, assetId);
      if (canDeleteTarget) {
        const expectedIdentity = placedIdentity ?? sessionCreatedTargetIdentities.get(target);
        try {
          await unlinkPlacedTargetIfMatchingIdentity(target, expectedIdentity);
          sessionCreatedTargets.delete(target);
          sessionCreatedTargetIdentities.delete(target);
          newlyPublishedTargets.delete(assetId);
          committedAssetTargets.delete(assetId);
          clearFailedPlacementTracking(assetId);
        } catch {
          // Retain ownership maps + pendingFailedPlacements so rollback / abort retries unlinking once EPERM clears.
          newlyPublishedTargets.set(assetId, { target, sha256, placedIdentity: expectedIdentity });
          committedAssetTargets.set(assetId, { target, sha256, placedIdentity: expectedIdentity });
          pendingFailedPlacements.add(assetId);
        }
      } else {
        newlyPublishedTargets.delete(assetId);
        committedAssetTargets.delete(assetId);
        clearFailedPlacementTracking(assetId);
      }
    };

    try {
      await placeVerifiedBlob(stagedPath, target, sha256, expectedBytes, recordPlacedOwnership);
    } catch {
      if (targetPlaced) {
        await rollbackUnmarkedPlacement();
      } else if (publishOptions?.preserveStagedOnError !== true) {
        await unlinkIfPresent(stagedPath).catch(() => undefined);
      }
      return { ok: false, error: STORE_FAILED };
    }

    let marked = false;
    let markThrew = false;
    try {
      marked = options.assets.markStored(assetId, target);
    } catch {
      markThrew = true;
    }
    if (!marked) {
      await rollbackUnmarkedPlacement();
      return { ok: false, error: markThrew ? STORE_FAILED : 'Asset is not registered' };
    }
    clearFailedPlacementTracking(assetId);
    return { ok: true };
  };

  const startUpload = async (uploadId: string, expectedBytes: number): Promise<boolean> => {
    const path = join(options.directory, `${randomUUID()}.upload`);
    try {
      await ensureSafeOriginalsDirectory();
      uploads.set(uploadId, {
        path,
        handle: await open(path, 'w'),
        expectedBytes,
        written: 0,
        handleClosed: false,
      });
      return true;
    } catch {
      await unlink(path).catch(() => undefined);
      return false;
    }
  };

  /** Runs `step` once every earlier step for this asset has finished. */
  const inOrder = <T>(assetId: string, step: () => Promise<T>): Promise<T> => {
    const previous = queues.get(assetId) ?? Promise.resolve();
    const next = previous.then(step);
    const settled = next.catch(() => undefined);
    queues.set(assetId, settled);
    void settled.then(() => {
      if (queues.get(assetId) === settled) queues.delete(assetId);
    });
    return next;
  };

  /** Must already hold `inOrder(assetId)` (never re-enters `inOrder`). */
  const rollbackCommittedAssetBody = async (
    assetId: string,
    rollbackOptions?: { readonly retireAssetRegistration?: boolean },
  ): Promise<void> => {
    const tracked =
      committedAssetTargets.get(assetId) ??
      newlyPublishedTargets.get(assetId) ??
      assetPublishedTarget.get(assetId);
    const sha256 = tracked?.sha256 ?? options.assets.get(assetId)?.sha256;
    if (sha256 === undefined) {
      if (rollbackOptions?.retireAssetRegistration === true) {
        options.assets.remove?.(assetId);
      }
      pendingRollbackAssets.delete(assetId);
      clearFailedPlacementTracking(assetId);
      return;
    }
    await inChecksumOrder<void>(sha256, async () => {
      const activeTracked =
        committedAssetTargets.get(assetId) ??
        newlyPublishedTargets.get(assetId) ??
        assetPublishedTarget.get(assetId);
      const activeCreated = newlyPublishedTargets.get(assetId);
      const target = activeTracked?.target ?? options.assets.get(assetId)?.storedPath;
      if (target === undefined) {
        if (rollbackOptions?.retireAssetRegistration === true) {
          options.assets.remove?.(assetId);
        }
        releasePublishedTargetRef(assetId);
        pendingRollbackAssets.delete(assetId);
        newlyPublishedTargets.delete(assetId);
        committedAssetTargets.delete(assetId);
        clearFailedPlacementTracking(assetId);
        return;
      }
      const canDeleteIfUnreferenced =
        activeCreated !== undefined || sessionCreatedTargets.has(target);
      if (!canDeleteIfUnreferenced || isTargetReferencedElsewhere(target, assetId)) {
        if (rollbackOptions?.retireAssetRegistration === true) {
          options.assets.remove?.(assetId);
        }
        releasePublishedTargetRef(assetId);
        pendingRollbackAssets.delete(assetId);
        newlyPublishedTargets.delete(assetId);
        committedAssetTargets.delete(assetId);
        clearFailedPlacementTracking(assetId);
        return;
      }
      const expectedIdentity =
        activeTracked?.placedIdentity ??
        activeCreated?.placedIdentity ??
        sessionCreatedTargetIdentities.get(target);
      pendingRollbackAssets.add(assetId);
      try {
        await unlinkPlacedTargetIfMatchingIdentity(target, expectedIdentity);
      } catch (error) {
        // Preserve SQLite registration + sessionCreatedTargets + committedAssetTargets so retry unlinks once EPERM clears.
        committedAssetTargets.set(assetId, { target, sha256, placedIdentity: expectedIdentity });
        throw error;
      }
      if (rollbackOptions?.retireAssetRegistration === true) {
        options.assets.remove?.(assetId);
      }
      releasePublishedTargetRef(assetId);
      pendingRollbackAssets.delete(assetId);
      sessionCreatedTargets.delete(target);
      sessionCreatedTargetIdentities.delete(target);
      newlyPublishedTargets.delete(assetId);
      committedAssetTargets.delete(assetId);
      clearFailedPlacementTracking(assetId);
    });
  };
  /** Serializes verification, publication, reference updates, and deletion for a checksum path. */
  const inChecksumOrder = <T>(sha256: string, step: () => Promise<T>): Promise<T> => {
    const previous = checksumQueues.get(sha256) ?? Promise.resolve();
    const next = previous.then(step);
    const settled = next.catch(() => undefined);
    checksumQueues.set(sha256, settled);
    void settled.then(() => {
      if (checksumQueues.get(sha256) === settled) checksumQueues.delete(sha256);
    });
    return next;
  };

  return {
    async storeRegisteredOriginal(asset, bytes) {
      if (
        bytes.byteLength !== asset.bytes ||
        createHash('sha256').update(bytes).digest('hex') !== asset.sha256
      )
        return { ok: false, error: 'Original does not match its registration' };
      const target = join(options.directory, `${asset.sha256}.bin`);
      const partial = `${target}.${randomUUID()}.partial`;
      return inChecksumOrder<StoreOriginalResult>(asset.sha256, async () => {
        try {
          await mkdir(options.directory, { recursive: true });
          const directory = await lstat(options.directory);
          if (!directory.isDirectory() || directory.isSymbolicLink())
            throw new Error('unsafe directory');
          const staged = await open(partial, 'wx');
          try {
            await staged.writeFile(bytes);
          } finally {
            await staged.close();
          }
          try {
            await link(partial, target);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          }
          await unlink(partial);
          const verified = await inspectCanonicalRegularBlob(
            options.directory,
            asset.sha256,
            asset.bytes,
            openForRead,
          );
          if (verified.kind !== 'valid-regular-blob') throw new Error('changed target');
          if (!options.assets.registerStored(asset, target))
            return {
              ok: false,
              error: 'Speech reference registration conflicts with existing media',
            };
          recordPublishedTargetRef(asset.id, target, asset.sha256);
          return { ok: true };
        } catch {
          await unlink(partial).catch(() => undefined);
          return { ok: false, error: STORE_FAILED };
        }
      });
    },

    async storeOriginal(assetId, bytes) {
      return inOrder<StoreOriginalResult>(assetId, async () => {
        const asset = options.assets.get(assetId);
        if (asset === undefined) return { ok: false, error: 'Asset is not registered' };
        if (bytes.byteLength !== asset.bytes) {
          return { ok: false, error: 'Original size does not match its registration' };
        }
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        if (sha256 !== asset.sha256) {
          return { ok: false, error: 'Original does not match its registered checksum' };
        }
        return inChecksumOrder<StoreOriginalResult>(sha256, async () => {
          const target = join(options.directory, `${sha256}.bin`);
          const partial = `${target}.${randomUUID()}.partial`;
          try {
            await ensureSafeOriginalsDirectory();
            await writeFile(partial, bytes);
          } catch {
            await unlinkIfPresent(partial).catch(() => undefined);
            return { ok: false, error: STORE_FAILED };
          }
          return publishVerifiedUpload(partial, assetId, sha256, bytes.byteLength);
        });
      });
    },

    beginOriginalUpload(uploadId, expectedBytes) {
      return inOrder<StoreOriginalResult>(uploadId, async () => {
        if (
          !Number.isSafeInteger(expectedBytes) ||
          expectedBytes < 1 ||
          expectedBytes > MAX_LOCAL_ORIGINAL_BYTES
        ) {
          return { ok: false, error: 'Original size is invalid' };
        }
        try {
          await discardUpload(uploadId);
          await discardStagedUpload(uploadId);
        } catch {
          return { ok: false, error: STORE_FAILED };
        }
        return (await startUpload(uploadId, expectedBytes))
          ? { ok: true }
          : { ok: false, error: STORE_FAILED };
      });
    },

    appendOriginalChunk(assetId, offset, bytes) {
      return inOrder<StoreOriginalResult>(assetId, async () => {
        const asset = options.assets.get(assetId);
        if (bytes.byteLength > MAX_ORIGINAL_CHUNK_BYTES) {
          return { ok: false, error: 'Original piece is larger than one message allows' };
        }
        let upload = uploads.get(assetId);
        if (upload === undefined) {
          if (asset === undefined) return { ok: false, error: 'Asset is not registered' };
          if (offset !== 0) return { ok: false, error: 'Original upload is out of order' };
          if (!(await startUpload(assetId, asset.bytes))) {
            return { ok: false, error: STORE_FAILED };
          }
          upload = uploads.get(assetId);
        } else if (offset === 0 && (upload.written > 0 || upload.handleClosed)) {
          try {
            await discardUpload(assetId);
          } catch {
            return { ok: false, error: STORE_FAILED };
          }
          if (asset === undefined) return { ok: false, error: 'Asset is not registered' };
          if (!(await startUpload(assetId, asset.bytes))) {
            return { ok: false, error: STORE_FAILED };
          }
          upload = uploads.get(assetId);
        }
        if (upload === undefined || upload.handleClosed) return { ok: false, error: STORE_FAILED };
        if (offset !== upload.written) {
          await discardUpload(assetId).catch(() => undefined);
          return { ok: false, error: 'Original upload is out of order' };
        }
        if (upload.written + bytes.byteLength > upload.expectedBytes) {
          await discardUpload(assetId).catch(() => undefined);
          return { ok: false, error: 'Original size does not match its registration' };
        }
        try {
          let position = 0;
          while (position < bytes.byteLength) {
            const { bytesWritten } = await upload.handle.write(
              bytes,
              position,
              bytes.byteLength - position,
            );
            position += bytesWritten;
          }
        } catch {
          await discardUpload(assetId).catch(() => undefined);
          return { ok: false, error: STORE_FAILED };
        }
        upload.written += bytes.byteLength;
        return { ok: true };
      });
    },

    finishOriginalUpload(uploadId, assetId = uploadId) {
      if (assetId !== uploadId) {
        uploadToAssetAlias.set(uploadId, assetId);
      }
      return inOrder<StoreOriginalResult>(uploadId, async () => {
        if (assetId !== uploadId) {
          uploadToAssetAlias.set(uploadId, assetId);
        }
        const verified = await verifyFinishedUpload(uploadId, assetId);
        if (!verified.ok) {
          if (
            !uploads.has(uploadId) &&
            !stagedUploads.has(uploadId) &&
            !pendingFailedPlacements.has(assetId)
          ) {
            uploadToAssetAlias.delete(uploadId);
          }
          return verified;
        }
        const result = await inChecksumOrder<StoreOriginalResult>(verified.sha256, () =>
          publishVerifiedUpload(verified.path, assetId, verified.sha256, verified.bytes),
        );
        if (!result.ok && pendingFailedPlacements.has(assetId)) {
          uploadFailedPlacementAsset.set(uploadId, assetId);
        }
        if (result.ok || !(await pathExistsLstat(verified.path))) {
          uploads.delete(uploadId);
        } else {
          const retained = uploads.get(uploadId);
          if (retained !== undefined) retained.failedVerification = true;
        }
        if (
          result.ok ||
          (!uploads.has(uploadId) &&
            !stagedUploads.has(uploadId) &&
            !pendingFailedPlacements.has(assetId))
        ) {
          uploadToAssetAlias.delete(uploadId);
        }
        return result;
      });
    },

    stageProjectOriginalUpload(uploadId, assetId = uploadId) {
      if (assetId !== uploadId) {
        uploadToAssetAlias.set(uploadId, assetId);
      }
      return inOrder<StoreOriginalResult>(uploadId, async () => {
        if (assetId !== uploadId) {
          uploadToAssetAlias.set(uploadId, assetId);
        }
        const verified = await verifyFinishedUpload(uploadId, assetId);
        if (!verified.ok) {
          if (
            !uploads.has(uploadId) &&
            !stagedUploads.has(uploadId) &&
            !pendingFailedPlacements.has(assetId)
          ) {
            uploadToAssetAlias.delete(uploadId);
          }
          return verified;
        }
        try {
          await discardStagedUpload(uploadId);
        } catch {
          const retained = uploads.get(uploadId);
          if (retained !== undefined) retained.failedVerification = true;
          try {
            await unlinkIfPresent(verified.path);
            uploads.delete(uploadId);
          } catch {
            // Keep upload in `uploads` so abortOriginalUpload retries unlinking both files.
          }
          return { ok: false, error: STORE_FAILED };
        }
        stagedUploads.set(uploadId, {
          path: verified.path,
          assetId,
          sha256: verified.sha256,
          bytes: verified.bytes,
        });
        uploads.delete(uploadId);
        return { ok: true };
      });
    },

    commitOriginalUpload(uploadId) {
      if (!stagedUploads.has(uploadId) && !queues.has(uploadId)) {
        // Final checksum-named files are immutable shared blobs; ownership lives in local_assets.
        return;
      }
      return inOrder<StoreOriginalResult>(uploadId, async () => {
        const staged = stagedUploads.get(uploadId);
        if (staged === undefined) return { ok: true };
        if (staged.assetId !== uploadId) {
          uploadToAssetAlias.set(uploadId, staged.assetId);
        }
        return inChecksumOrder<StoreOriginalResult>(staged.sha256, async () => {
          if (options.assets.get(staged.assetId) === undefined) {
            try {
              await unlinkIfPresent(staged.path);
              stagedUploads.delete(uploadId);
              if (!uploads.has(uploadId) && !pendingFailedPlacements.has(staged.assetId)) {
                uploadToAssetAlias.delete(uploadId);
              }
            } catch {
              // Keep staged entry so abortOriginalUpload can retry unlinking once the lock clears.
            }
            return { ok: false, error: 'Asset is not registered' };
          }
          const result = await publishVerifiedUpload(
            staged.path,
            staged.assetId,
            staged.sha256,
            staged.bytes,
            { preserveStagedOnError: true },
          );
          if (!result.ok && pendingFailedPlacements.has(staged.assetId)) {
            uploadFailedPlacementAsset.set(uploadId, staged.assetId);
          }
          if (result.ok || !(await pathExistsLstat(staged.path))) {
            stagedUploads.delete(uploadId);
          }
          if (
            result.ok ||
            (!uploads.has(uploadId) &&
              !stagedUploads.has(uploadId) &&
              !pendingFailedPlacements.has(staged.assetId))
          ) {
            uploadToAssetAlias.delete(uploadId);
          }
          return result;
        });
      });
    },

    rollbackCommittedOriginalUpload(assetId, rollbackOptions) {
      return inOrder<void>(assetId, () => rollbackCommittedAssetBody(assetId, rollbackOptions));
    },

    verifyStoredOriginal(asset) {
      if (asset.storedPath === undefined) return Promise.resolve(false);
      const storedPath = asset.storedPath;
      return inChecksumOrder<boolean>(asset.sha256, async () => {
        try {
          if (resolve(storedPath) !== resolve(join(options.directory, `${asset.sha256}.bin`))) {
            return false;
          }
          const inspected = await inspectCanonicalRegularBlob(
            options.directory,
            asset.sha256,
            asset.bytes,
            openForRead,
          );
          return inspected.kind === 'valid-regular-blob';
        } catch {
          return false;
        }
      });
    },

    async abortOriginalUpload(uploadId) {
      let firstError: unknown;
      let separateFailedAssetId: string | undefined;
      try {
        await inOrder<void>(uploadId, async () => {
          let stepError: unknown;
          try {
            await discardUpload(uploadId);
          } catch (error) {
            stepError = error;
          }
          try {
            await discardStagedUpload(uploadId);
          } catch (error) {
            stepError ??= error;
          }
          const targetAssetId =
            uploadFailedPlacementAsset.get(uploadId) ??
            uploadToAssetAlias.get(uploadId) ??
            uploadId;
          if (pendingFailedPlacements.has(uploadId)) {
            try {
              await rollbackCommittedAssetBody(uploadId);
              uploadFailedPlacementAsset.delete(uploadId);
            } catch (error) {
              stepError ??= error;
            }
          }
          if (targetAssetId !== uploadId && pendingFailedPlacements.has(targetAssetId)) {
            separateFailedAssetId = targetAssetId;
          } else if (
            !uploads.has(uploadId) &&
            !stagedUploads.has(uploadId) &&
            !pendingFailedPlacements.has(targetAssetId)
          ) {
            uploadToAssetAlias.delete(uploadId);
          }
          if (stepError !== undefined) throw stepError;
        });
      } catch (error) {
        firstError = error;
      }
      if (
        separateFailedAssetId !== undefined &&
        pendingFailedPlacements.has(separateFailedAssetId)
      ) {
        const targetAssetId = separateFailedAssetId;
        try {
          await inOrder<void>(targetAssetId, async () => {
            if (pendingFailedPlacements.has(targetAssetId)) {
              await rollbackCommittedAssetBody(targetAssetId);
            }
            uploadFailedPlacementAsset.delete(uploadId);
            if (!uploads.has(uploadId) && !stagedUploads.has(uploadId)) {
              uploadToAssetAlias.delete(uploadId);
            }
          });
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) throw firstError;
    },

    async abortAllOriginalUploads() {
      let firstError: unknown;
      const attemptedUploadIds = new Set<string>();
      for (let pass = 0; pass < 8; pass += 1) {
        if (queues.size > 0) {
          await Promise.allSettled([...queues.values()]);
        }
        const uploadIds = [
          ...new Set<string>([
            ...uploads.keys(),
            ...stagedUploads.keys(),
            ...uploadFailedPlacementAsset.keys(),
            ...uploadToAssetAlias.keys(),
          ]),
        ].filter((id) => !attemptedUploadIds.has(id));
        if (uploadIds.length === 0) break;
        for (const uploadId of uploadIds) {
          attemptedUploadIds.add(uploadId);
          try {
            await this.abortOriginalUpload(uploadId);
          } catch (error) {
            firstError ??= error;
          }
        }
      }
      if (queues.size > 0) {
        await Promise.allSettled([...queues.values()]);
      }
      for (const failedAssetId of [...pendingFailedPlacements]) {
        try {
          await inOrder<void>(failedAssetId, async () => {
            if (pendingFailedPlacements.has(failedAssetId)) {
              await rollbackCommittedAssetBody(failedAssetId);
            }
          });
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) throw firstError;
    },
  };
}

/** Removes the temporary files of uploads that an earlier run never finished. */
function removeStaleUploads(directory: string): void {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.upload')) continue;
    try {
      unlinkSync(join(directory, name));
    } catch {
      // A file that cannot be removed is tried again the next time the app starts.
    }
  }
}

/** The SHA-256 of a file, read in pieces, so the whole file is never held in memory. */
async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const piece of createReadStream(path)) hash.update(piece);
  return hash.digest('hex');
}

type CanonicalBlobInspection =
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid-directory' }
  | { readonly kind: 'replace-untrusted-link' }
  | { readonly kind: 'replace-corrupt-regular' }
  | { readonly kind: 'changed-during-read' }
  | { readonly kind: 'valid-regular-blob' };

function sameRegularBlobState(a: BigIntStats, b: BigIntStats, expectedSize: bigint): boolean {
  return (
    a.isFile() &&
    !a.isSymbolicLink() &&
    b.isFile() &&
    !b.isSymbolicLink() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === expectedSize &&
    b.size === expectedSize &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

async function readDigestFromHandleStart(
  handle: FileHandle,
  expectedBytes: number,
): Promise<{ readonly digest: string; readonly totalBytes: number }> {
  const hash = createHash('sha256');
  const chunkSize = Math.min(Math.max(expectedBytes, 4096), 256 * 1024);
  const buffer = Buffer.allocUnsafe(chunkSize);
  let position = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, position);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
    if (position > expectedBytes) break;
  }
  return { digest: hash.digest('hex'), totalBytes: position };
}

async function inspectCanonicalRegularBlob(
  directory: string,
  sha256: string,
  expectedBytes: number,
  openForRead: typeof open = open,
): Promise<CanonicalBlobInspection> {
  const expectedSize = BigInt(expectedBytes);
  let dirBefore: BigIntStats;
  try {
    dirBefore = await lstat(directory, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'absent' };
    }
    throw error;
  }
  if (!dirBefore.isDirectory() || dirBefore.isSymbolicLink()) {
    return { kind: 'invalid-directory' };
  }
  let canonicalDir: string;
  try {
    canonicalDir = await realpath(directory);
  } catch {
    return { kind: 'invalid-directory' };
  }
  const filename = `${sha256}.bin`;
  const target = join(directory, filename);
  let before: BigIntStats;
  try {
    before = await lstat(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'absent' };
    }
    throw error;
  }
  if (before.isSymbolicLink()) {
    return { kind: 'replace-untrusted-link' };
  }
  if (before.isDirectory()) {
    return { kind: 'invalid-directory' };
  }
  if (!before.isFile()) {
    return { kind: 'replace-untrusted-link' };
  }
  let canonicalTarget: string;
  try {
    canonicalTarget = await realpath(target);
  } catch {
    return { kind: 'replace-untrusted-link' };
  }
  if (canonicalTarget !== join(canonicalDir, filename)) {
    return { kind: 'replace-untrusted-link' };
  }
  if (before.size !== expectedSize) {
    return { kind: 'replace-corrupt-regular' };
  }

  const handle = await openForRead(target, 'r');
  try {
    const opened = await handle.stat({ bigint: true });
    if (!sameRegularBlobState(before, opened, expectedSize)) {
      return { kind: 'changed-during-read' };
    }
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk);
    }
    const digest = hash.digest('hex');

    const afterPass1 = await handle.stat({ bigint: true });
    if (!sameRegularBlobState(opened, afterPass1, expectedSize)) {
      return { kind: 'changed-during-read' };
    }

    const pass2 = await readDigestFromHandleStart(handle, expectedBytes);
    const afterPass2 = await handle.stat({ bigint: true });
    if (
      !sameRegularBlobState(opened, afterPass2, expectedSize) ||
      pass2.totalBytes !== expectedBytes ||
      pass2.digest !== digest
    ) {
      return { kind: 'changed-during-read' };
    }

    let latest: BigIntStats;
    let latestDir: BigIntStats;
    let latestCanonicalDir: string;
    let latestCanonicalTarget: string;
    try {
      latest = await lstat(target, { bigint: true });
      latestDir = await lstat(directory, { bigint: true });
      latestCanonicalDir = await realpath(directory);
      latestCanonicalTarget = await realpath(target);
    } catch {
      return { kind: 'changed-during-read' };
    }
    if (
      !sameRegularBlobState(opened, latest, expectedSize) ||
      !latestDir.isDirectory() ||
      latestDir.isSymbolicLink() ||
      latestDir.dev !== dirBefore.dev ||
      latestDir.ino !== dirBefore.ino ||
      latestCanonicalTarget !== join(latestCanonicalDir, filename)
    ) {
      return { kind: 'changed-during-read' };
    }
    if (digest !== sha256) {
      return { kind: 'replace-corrupt-regular' };
    }
    return { kind: 'valid-regular-blob' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function pathExistsLstat(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}
