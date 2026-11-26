import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isLocalProcessAlive } from '@joy-media/project-persistence/desktop';
import type { AssetRecordV1 } from '@joy-media/project-schema';

export const MAX_PROJECT_PACKAGE_PUBLISH_MEDIA_BYTES = 128 * 1024 * 1024;
export const MAX_PROJECT_PACKAGE_PUBLISH_ASSETS = 10_000;
const MAX_ABANDONED_PACKAGE_STAGE_REMOVALS = 16;

export interface VerifiedPackageMediaInput {
  readonly asset: AssetRecordV1;
  readonly bytes: Buffer;
}

export interface ProjectPackageOriginalPublishResult {
  readonly kind: 'project-package-originals-published';
  readonly assetIds: readonly string[];
  readonly uniqueOriginals: number;
}

export interface ProjectPackageOriginalPublishOptions {
  /** Narrow fault-injection seam for storage durability tests. */
  readonly syncFile?: (fd: number) => void;
  /** Additional fail-closed stage ownership check; the mandatory filesystem check always runs. */
  readonly stageOwnershipCheck?: (fd: number, stagePath: string) => boolean;
  /** Narrow write seam for asserting acquisition failures write no payload bytes. */
  readonly writeStage?: (fd: number, bytes: Buffer) => void;
  /** Test seam for invalidating the saved parent or owned stage before publication. */
  readonly beforePublish?: (stagePath: string, targetPath: string) => void;
}

export class ProjectPackageOriginalPublishError extends Error {
  constructor(
    readonly code:
      | 'PROJECT_PACKAGE_MEDIA_INPUT_INVALID'
      | 'PROJECT_PACKAGE_ORIGINAL_CHANGED'
      | 'PROJECT_PACKAGE_ORIGINAL_DIRECTORY_INVALID'
      | 'PROJECT_PACKAGE_ORIGINAL_PUBLISH_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'ProjectPackageOriginalPublishError';
  }
}

/** Resolve the native DB target without opening it writable or creating its parent. */
export function canonicalizeNativeProjectDatabasePath(databasePath: string): string {
  if (typeof databasePath !== 'string' || databasePath.length === 0 || databasePath === ':memory:')
    throw invalidOriginalDirectory();
  try {
    const requestedPath = resolve(databasePath);
    const entry = lstatSync(requestedPath, { throwIfNoEntry: false });
    if (entry !== undefined) {
      if (entry.isSymbolicLink() || !entry.isFile()) throw invalidOriginalDirectory();
      const canonicalPath = realpathSync(requestedPath);
      const canonicalStats = statSync(canonicalPath);
      if (!canonicalStats.isFile() || !sameFile(entry, canonicalStats))
        throw invalidOriginalDirectory();
      return canonicalPath;
    }

    const suffix = [basename(requestedPath)];
    let parent = dirname(requestedPath);
    for (;;) {
      const parentEntry = lstatSync(parent, { throwIfNoEntry: false });
      if (parentEntry !== undefined) {
        if (parentEntry.isSymbolicLink() || !parentEntry.isDirectory())
          throw invalidOriginalDirectory();
        const canonicalParent = realpathSync(parent);
        const canonicalStats = statSync(canonicalParent);
        if (!canonicalStats.isDirectory() || !samePath(canonicalParent, parent))
          throw invalidOriginalDirectory();
        return resolve(canonicalParent, ...suffix);
      }
      const nextParent = dirname(parent);
      if (nextParent === parent) throw invalidOriginalDirectory();
      suffix.unshift(basename(parent));
      parent = nextParent;
    }
  } catch (error) {
    if (error instanceof ProjectPackageOriginalPublishError) throw error;
    throw invalidOriginalDirectory();
  }
}

interface UniqueMediaOriginal {
  readonly sha256: string;
  readonly bytes: Buffer;
}

interface PublisherScope {
  readonly requestedDatabasePath: string;
  readonly canonicalDatabasePath: string;
  readonly databaseDevice: number;
  readonly databaseInode: number;
  readonly mediaDirectory: string;
  readonly mediaDevice: number;
  readonly mediaInode: number;
  readonly originalsDirectory: string;
  readonly originalsDevice: number;
  readonly originalsInode: number;
}

interface OwnedStage {
  readonly path: string;
  readonly device: number;
  readonly inode: number;
  size: number;
  modifiedTimeMs: number;
  changedTimeMs: number;
}

interface VerifiedFile {
  readonly stats: Stats;
}

/** Publish inspector-verified media into the private immutable originals directory. */
export function publishVerifiedPackageMedia(
  databasePath: string,
  media: readonly VerifiedPackageMediaInput[],
  options: ProjectPackageOriginalPublishOptions = {},
): ProjectPackageOriginalPublishResult {
  const uniqueMedia = validateMediaInput(media);
  const assetIds = media.map((entry) => entry.asset.id).sort();
  if (uniqueMedia.length === 0) {
    return { kind: 'project-package-originals-published', assetIds, uniqueOriginals: 0 };
  }
  const scope = resolvePrivateOriginalsDirectory(databasePath);
  const stages: OwnedStage[] = [];
  let cleanupFailed = false;

  try {
    reclaimAbandonedPackageStages(scope);
    for (const original of uniqueMedia) {
      assertPublisherScope(scope);
      const target = join(scope.originalsDirectory, `${original.sha256}.bin`);
      if (managedTargetExists(target, scope)) {
        verifyFile(target, scope, original.sha256, original.bytes.byteLength);
        syncOriginalsDirectory(scope, options.syncFile ?? fsyncSync);
        continue;
      }

      const stage = join(
        scope.originalsDirectory,
        `.joy-package-import-${process.pid}-${randomUUID()}.partial`,
      );
      let fd: number | undefined;
      try {
        fd = openSync(stage, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
        const opened = fstatSync(fd);
        if (!opened.isFile()) throw changedOriginal();
        const ownedStage: OwnedStage = {
          path: stage,
          device: opened.dev,
          inode: opened.ino,
          size: opened.size,
          modifiedTimeMs: opened.mtimeMs,
          changedTimeMs: opened.ctimeMs,
        };
        stages.push(ownedStage);
        assertOwnedEmptyStage(fd, ownedStage, scope);
        if (options.stageOwnershipCheck?.(fd, stage) === false) throw changedOriginal();
        (options.writeStage ?? writeFileSync)(fd, original.bytes);
        (options.syncFile ?? fsyncSync)(fd);
        const stagedStats = fstatSync(fd);
        ownedStage.size = stagedStats.size;
        ownedStage.modifiedTimeMs = stagedStats.mtimeMs;
        ownedStage.changedTimeMs = stagedStats.ctimeMs;
        verifyOwnedStage(fd, ownedStage, scope, original.sha256, original.bytes.byteLength);
        closeSync(fd);
        fd = undefined;
        options.beforePublish?.(stage, target);
        assertPublisherScope(scope);
        fd = openOwnedStage(stage, ownedStage, scope);
        verifyOwnedStage(fd, ownedStage, scope, original.sha256, original.bytes.byteLength);

        assertPublisherScope(scope);
        assertOwnedStagePath(stage, ownedStage, scope);
        if (managedTargetExists(target, scope)) {
          verifyFile(target, scope, original.sha256, original.bytes.byteLength);
          syncOriginalsDirectory(scope, options.syncFile ?? fsyncSync);
          continue;
        }

        assertPublisherScope(scope);
        assertOwnedStagePath(stage, ownedStage, scope);
        let linked = false;
        try {
          // Node exposes pathname-based link operations here rather than an
          // open-directory-relative linkat API. Revalidate both paths and
          // recorded identities immediately before linking; this does not
          // claim protection from an out-of-band directory replacement in
          // the small interval between that check and the OS operation.
          linkSync(stage, target);
          linked = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }

        const published = verifyFile(target, scope, original.sha256, original.bytes.byteLength);
        if (linked && !sameFile(opened, published.stats)) throw changedOriginal();
        syncOriginalsDirectory(scope, options.syncFile ?? fsyncSync);
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            // Preserve the publication result.
          }
        }
      }
    }
  } catch (error) {
    if (error instanceof ProjectPackageOriginalPublishError) throw error;
    throw new ProjectPackageOriginalPublishError(
      'PROJECT_PACKAGE_ORIGINAL_PUBLISH_FAILED',
      'Verified project media could not be safely published.',
    );
  } finally {
    for (const stage of stages) {
      try {
        assertPublisherScope(scope);
      } catch {
        cleanupFailed = true;
        continue;
      }
      try {
        const pathStats = lstatSync(stage.path);
        if (
          !pathStats.isFile() ||
          pathStats.isSymbolicLink() ||
          pathStats.dev !== stage.device ||
          pathStats.ino !== stage.inode
        ) {
          cleanupFailed = true;
          continue;
        }
        unlinkSync(stage.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') cleanupFailed = true;
      }
    }
  }

  if (cleanupFailed) {
    throw new ProjectPackageOriginalPublishError(
      'PROJECT_PACKAGE_ORIGINAL_PUBLISH_FAILED',
      'A private project media staging file could not be cleaned up.',
    );
  }

  return {
    kind: 'project-package-originals-published',
    assetIds,
    uniqueOriginals: uniqueMedia.length,
  };
}

/**
 * Stream to EOF or the successful-removal limit, using constant extra memory.
 * Names and owner probes may take O(N): a scan/attempt cap would indefinitely
 * hide abandoned stages behind ordinary originals or live importers.
 */
function reclaimAbandonedPackageStages(scope: PublisherScope): void {
  assertPublisherScope(scope);
  const directory = opendirSync(scope.originalsDirectory, { bufferSize: 32 });
  try {
    let removed = 0;
    while (removed < MAX_ABANDONED_PACKAGE_STAGE_REMOVALS) {
      assertPublisherScope(scope);
      const entry = directory.readSync();
      if (entry === null) break;
      if (reclaimAbandonedPackageStage(scope, entry.name)) removed += 1;
    }
    assertPublisherScope(scope);
  } finally {
    try {
      directory.closeSync();
    } catch {
      // Preserve the reclamation result.
    }
  }
}

function reclaimAbandonedPackageStage(scope: PublisherScope, name: string): boolean {
  const match =
    /^\.joy-package-import-([1-9]\d*)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.partial$/u.exec(
      name,
    );
  if (match === null || match[0] !== name) return false;
  const ownerPid = Number(match[1]);
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) return false;

  const path = join(scope.originalsDirectory, name);
  let fd: number | undefined;
  try {
    assertPublisherScope(scope);
    const stats = lstatSync(path);
    if (
      !stats.isFile() ||
      stats.isSymbolicLink() ||
      !Number.isSafeInteger(stats.size) ||
      stats.size < 0 ||
      stats.size > MAX_PROJECT_PACKAGE_PUBLISH_MEDIA_BYTES
    ) {
      return false;
    }
    const stage: OwnedStage = {
      path,
      device: stats.dev,
      inode: stats.ino,
      size: stats.size,
      modifiedTimeMs: stats.mtimeMs,
      changedTimeMs: stats.ctimeMs,
    };
    // Only ESRCH proves abandonment; reused PIDs and uncertain probes stay live.
    if (isLocalProcessAlive(ownerPid)) return false;
    fd = openOwnedStage(path, stage, scope);
    if (isLocalProcessAlive(ownerPid)) return false;
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      !matchesOwnedStage(opened, stage) ||
      opened.size !== stage.size ||
      opened.mtimeMs !== stage.modifiedTimeMs ||
      opened.ctimeMs !== stage.changedTimeMs
    ) {
      return false;
    }
    assertOwnedStagePath(path, stage, scope);
    // As with publication, Node's pathname API leaves a small check/use window.
    // Remove only the validated .partial alias, never its immutable .bin link.
    unlinkSync(path);
    return true;
  } catch {
    // A missing, replaced, or inaccessible entry is harmless. A changed parent
    // or DB authority must still prevent this invocation from publishing media.
    assertPublisherScope(scope);
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Preserve the reclamation result.
      }
    }
  }
}

function validateMediaInput(
  media: readonly VerifiedPackageMediaInput[],
): readonly UniqueMediaOriginal[] {
  if (!Array.isArray(media) || media.length > MAX_PROJECT_PACKAGE_PUBLISH_ASSETS)
    throw invalidMediaInput();
  const ids = new Set<string>();
  const unique = new Map<string, UniqueMediaOriginal>();
  let totalBytes = 0;
  for (const entry of media) {
    if (typeof entry !== 'object' || entry === null || !(entry.bytes instanceof Buffer))
      throw invalidMediaInput();
    const { asset, bytes } = entry;
    if (
      typeof asset !== 'object' ||
      asset === null ||
      typeof asset.id !== 'string' ||
      asset.id.length === 0 ||
      asset.id.length > 256 ||
      ids.has(asset.id) ||
      (asset.kind !== 'audio' && asset.kind !== 'image' && asset.kind !== 'video') ||
      typeof asset.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(asset.sha256) ||
      !Number.isSafeInteger(asset.bytes) ||
      asset.bytes !== bytes.byteLength ||
      bytes.byteLength < 1
    ) {
      throw invalidMediaInput();
    }
    ids.add(asset.id);
    totalBytes += bytes.byteLength;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > MAX_PROJECT_PACKAGE_PUBLISH_MEDIA_BYTES)
      throw invalidMediaInput();

    const actualHash = createHash('sha256').update(bytes).digest('hex');
    if (actualHash !== asset.sha256) throw changedOriginal();
    const existing = unique.get(asset.sha256);
    if (existing !== undefined) {
      if (!existing.bytes.equals(bytes)) throw changedOriginal();
    } else {
      unique.set(asset.sha256, { sha256: asset.sha256, bytes });
    }
  }
  return [...unique.values()].sort((left, right) => left.sha256.localeCompare(right.sha256));
}

function resolvePrivateOriginalsDirectory(databasePath: string): PublisherScope {
  if (typeof databasePath !== 'string' || databasePath.length === 0 || databasePath === ':memory:')
    throw invalidOriginalDirectory();
  try {
    const requestedDatabasePath = resolve(databasePath);
    const databaseEntry = lstatSync(requestedDatabasePath);
    if (databaseEntry.isSymbolicLink() || !databaseEntry.isFile()) throw invalidOriginalDirectory();
    const canonicalDatabasePath = realpathSync(requestedDatabasePath);
    const databaseStats = statSync(canonicalDatabasePath);
    if (!databaseStats.isFile()) throw invalidOriginalDirectory();
    // The supported profile root is the directory containing the application's
    // canonical SQLite database. This matches the native project store's
    // `<profile>/media/originals` layout; caller-supplied paths never select a
    // separate media root.
    const databaseDirectory = dirname(canonicalDatabasePath);
    const mediaDirectory = ensurePrivateChildDirectory(databaseDirectory, 'media');
    const originalsDirectory = ensurePrivateChildDirectory(mediaDirectory, 'originals');
    const mediaStats = statSync(mediaDirectory);
    const originalsStats = statSync(originalsDirectory);
    return {
      requestedDatabasePath,
      canonicalDatabasePath,
      databaseDevice: databaseStats.dev,
      databaseInode: databaseStats.ino,
      mediaDirectory,
      mediaDevice: mediaStats.dev,
      mediaInode: mediaStats.ino,
      originalsDirectory,
      originalsDevice: originalsStats.dev,
      originalsInode: originalsStats.ino,
    };
  } catch (error) {
    if (error instanceof ProjectPackageOriginalPublishError) throw error;
    throw invalidOriginalDirectory();
  }
}

function assertPublisherScope(scope: PublisherScope): void {
  try {
    const databaseEntry = lstatSync(scope.requestedDatabasePath);
    if (databaseEntry.isSymbolicLink() || !databaseEntry.isFile()) throw invalidOriginalDirectory();
    const mediaEntry = lstatSync(scope.mediaDirectory);
    if (mediaEntry.isSymbolicLink() || !mediaEntry.isDirectory()) throw invalidOriginalDirectory();
    const originalsEntry = lstatSync(scope.originalsDirectory);
    if (originalsEntry.isSymbolicLink() || !originalsEntry.isDirectory()) {
      throw invalidOriginalDirectory();
    }
    const databasePath = realpathSync(scope.requestedDatabasePath);
    const databaseStats = statSync(databasePath);
    const mediaPath = realpathSync(scope.mediaDirectory);
    const mediaStats = statSync(mediaPath);
    const originalsPath = realpathSync(scope.originalsDirectory);
    const originalsStats = statSync(originalsPath);
    if (
      !samePath(databasePath, scope.canonicalDatabasePath) ||
      !databaseStats.isFile() ||
      !sameIdentity(databaseStats, scope.databaseDevice, scope.databaseInode) ||
      !samePath(mediaPath, scope.mediaDirectory) ||
      !mediaStats.isDirectory() ||
      !sameIdentity(mediaStats, scope.mediaDevice, scope.mediaInode) ||
      !samePath(originalsPath, scope.originalsDirectory) ||
      !originalsStats.isDirectory() ||
      !sameIdentity(originalsStats, scope.originalsDevice, scope.originalsInode)
    ) {
      throw invalidOriginalDirectory();
    }
  } catch (error) {
    if (error instanceof ProjectPackageOriginalPublishError) throw error;
    throw invalidOriginalDirectory();
  }
}

function ensurePrivateChildDirectory(parent: string, name: string): string {
  const directory = join(parent, name);
  try {
    mkdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const entry = lstatSync(directory);
  if (entry.isSymbolicLink() || !entry.isDirectory()) throw invalidOriginalDirectory();
  const canonical = realpathSync(directory);
  if (!samePath(canonical, directory) || !statSync(canonical).isDirectory())
    throw invalidOriginalDirectory();
  return directory;
}

function verifyFile(
  path: string,
  scope: PublisherScope,
  expectedHash: string,
  expectedBytes: number,
): VerifiedFile {
  let fd: number | undefined;
  try {
    assertPublisherScope(scope);
    if (!samePath(dirname(path), scope.originalsDirectory)) throw changedOriginal();
    const beforePath = lstatSync(path);
    if (!beforePath.isFile() || beforePath.isSymbolicLink()) throw changedOriginal();
    const canonicalPath = realpathSync(path);
    if (
      !samePath(dirname(canonicalPath), scope.originalsDirectory) ||
      !samePath(canonicalPath, path)
    )
      throw changedOriginal();
    const before = statSync(canonicalPath);
    if (!before.isFile() || before.size !== expectedBytes) throw changedOriginal();
    fd = openSync(canonicalPath, constants.O_RDONLY);
    const opened = fstatSync(fd);
    if (!sameFile(before, opened) || opened.size !== expectedBytes) throw changedOriginal();
    const hash = hashDescriptor(fd, expectedBytes);
    const after = fstatSync(fd);
    const finalPath = realpathSync(path);
    const finalPathStats = lstatSync(path);
    if (
      hash !== expectedHash ||
      !sameFile(opened, after) ||
      !sameFile(after, finalPathStats) ||
      !samePath(finalPath, path) ||
      finalPathStats.isSymbolicLink() ||
      after.size !== expectedBytes ||
      finalPathStats.size !== expectedBytes
    ) {
      throw changedOriginal();
    }
    assertPublisherScope(scope);
    return { stats: after };
  } catch (error) {
    if (error instanceof ProjectPackageOriginalPublishError) throw error;
    throw changedOriginal();
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The publisher has already classified the file result.
      }
    }
  }
}

function managedTargetExists(path: string, scope: PublisherScope): boolean {
  assertPublisherScope(scope);
  if (!samePath(dirname(path), scope.originalsDirectory)) throw changedOriginal();
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw changedOriginal();
  }
}

function verifyOwnedStage(
  fd: number,
  stage: OwnedStage,
  scope: PublisherScope,
  expectedHash: string,
  expectedBytes: number,
): void {
  try {
    assertPublisherScope(scope);
    const pathStats = lstatSync(stage.path);
    const opened = fstatSync(fd);
    if (
      !pathStats.isFile() ||
      pathStats.isSymbolicLink() ||
      !matchesOwnedStage(pathStats, stage) ||
      !matchesOwnedStage(opened, stage) ||
      pathStats.size !== expectedBytes ||
      opened.size !== expectedBytes ||
      pathStats.mtimeMs !== stage.modifiedTimeMs ||
      pathStats.ctimeMs !== stage.changedTimeMs ||
      opened.mtimeMs !== stage.modifiedTimeMs ||
      opened.ctimeMs !== stage.changedTimeMs
    ) {
      throw changedOriginal();
    }
    if (hashDescriptor(fd, expectedBytes) !== expectedHash) throw changedOriginal();
    const after = fstatSync(fd);
    const finalPathStats = lstatSync(stage.path);
    if (
      !matchesOwnedStage(after, stage) ||
      !matchesOwnedStage(finalPathStats, stage) ||
      finalPathStats.isSymbolicLink() ||
      after.size !== expectedBytes ||
      finalPathStats.size !== expectedBytes ||
      after.mtimeMs !== stage.modifiedTimeMs ||
      after.ctimeMs !== stage.changedTimeMs ||
      finalPathStats.mtimeMs !== stage.modifiedTimeMs ||
      finalPathStats.ctimeMs !== stage.changedTimeMs
    ) {
      throw changedOriginal();
    }
  } catch (error) {
    if (error instanceof ProjectPackageOriginalPublishError) throw error;
    throw changedOriginal();
  }
}

function assertOwnedEmptyStage(fd: number, stage: OwnedStage, scope: PublisherScope): void {
  try {
    assertPublisherScope(scope);
    if (!samePath(dirname(stage.path), scope.originalsDirectory)) throw changedOriginal();
    const opened = fstatSync(fd);
    const pathStats = lstatSync(stage.path);
    if (
      !opened.isFile() ||
      !pathStats.isFile() ||
      pathStats.isSymbolicLink() ||
      !matchesOwnedStage(opened, stage) ||
      !matchesOwnedStage(pathStats, stage) ||
      opened.size !== 0 ||
      pathStats.size !== 0 ||
      opened.mtimeMs !== stage.modifiedTimeMs ||
      opened.ctimeMs !== stage.changedTimeMs ||
      pathStats.mtimeMs !== stage.modifiedTimeMs ||
      pathStats.ctimeMs !== stage.changedTimeMs
    ) {
      throw changedOriginal();
    }
    assertPublisherScope(scope);
  } catch (error) {
    if (error instanceof ProjectPackageOriginalPublishError) throw error;
    throw changedOriginal();
  }
}

function openOwnedStage(path: string, stage: OwnedStage, scope: PublisherScope): number {
  assertPublisherScope(scope);
  const pathStats = lstatSync(path);
  if (!pathStats.isFile() || pathStats.isSymbolicLink() || !matchesOwnedStage(pathStats, stage)) {
    throw changedOriginal();
  }
  const fd = openSync(path, constants.O_RDONLY);
  try {
    const opened = fstatSync(fd);
    if (!matchesOwnedStage(opened, stage)) throw changedOriginal();
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function assertOwnedStagePath(path: string, stage: OwnedStage, scope: PublisherScope): void {
  assertPublisherScope(scope);
  const pathStats = lstatSync(path);
  if (
    !pathStats.isFile() ||
    pathStats.isSymbolicLink() ||
    !matchesOwnedStage(pathStats, stage) ||
    pathStats.size !== stage.size ||
    pathStats.mtimeMs !== stage.modifiedTimeMs ||
    pathStats.ctimeMs !== stage.changedTimeMs
  ) {
    throw changedOriginal();
  }
}

function matchesOwnedStage(stats: Stats, stage: OwnedStage): boolean {
  return stats.dev === stage.device && stats.ino === stage.inode;
}

function hashDescriptor(fd: number, expectedBytes: number): string {
  const digest = createHash('sha256');
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  while (offset < expectedBytes) {
    const count = readSync(
      fd,
      chunk,
      0,
      Math.min(chunk.byteLength, expectedBytes - offset),
      offset,
    );
    if (count === 0) throw changedOriginal();
    digest.update(chunk.subarray(0, count));
    offset += count;
  }
  const extra = Buffer.allocUnsafe(1);
  if (readSync(fd, extra, 0, 1, expectedBytes) !== 0) throw changedOriginal();
  return digest.digest('hex');
}

function syncOriginalsDirectory(scope: PublisherScope, syncFile: (fd: number) => void): void {
  assertPublisherScope(scope);
  if (process.platform === 'win32') return;
  let fd: number | undefined;
  try {
    fd = openSync(scope.originalsDirectory, constants.O_RDONLY);
    const opened = fstatSync(fd);
    if (!matchesIdentity(opened, scope.originalsDevice, scope.originalsInode))
      throw invalidOriginalDirectory();
    syncFile(fd);
    assertPublisherScope(scope);
  } catch {
    throw new ProjectPackageOriginalPublishError(
      'PROJECT_PACKAGE_ORIGINAL_PUBLISH_FAILED',
      'Verified project media could not be safely published.',
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameIdentity(stats: Stats, device: number, inode: number): boolean {
  return matchesIdentity(stats, device, inode);
}

function matchesIdentity(stats: Stats, device: number, inode: number): boolean {
  return stats.dev === device && stats.ino === inode;
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = resolve(value).replace(/[\\/]+$/u, '');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

function invalidMediaInput(): ProjectPackageOriginalPublishError {
  return new ProjectPackageOriginalPublishError(
    'PROJECT_PACKAGE_MEDIA_INPUT_INVALID',
    'The verified project media input is invalid.',
  );
}

function invalidOriginalDirectory(): ProjectPackageOriginalPublishError {
  return new ProjectPackageOriginalPublishError(
    'PROJECT_PACKAGE_ORIGINAL_DIRECTORY_INVALID',
    'The private project media directory is unavailable.',
  );
}

function changedOriginal(): ProjectPackageOriginalPublishError {
  return new ProjectPackageOriginalPublishError(
    'PROJECT_PACKAGE_ORIGINAL_CHANGED',
    'Verified project media changed before publication.',
  );
}
