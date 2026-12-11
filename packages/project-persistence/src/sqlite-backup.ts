/**
 * Pre-migration SQLite/WAL backup snapshotter and SHA-256 verifier (PORT-02-T1).
 *
 * Uses `node:sqlite`'s online `backup()` API on a read-only source connection so committed WAL
 * frames are captured atomically into a self-contained snapshot database without checkpointing or
 * mutating the source database or its `-wal` file. Verification operates exclusively on the
 * backup directory with `?immutable=1` and never touches the source database.
 */
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statfsSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
  type Stats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export const PRE_MIGRATION_BACKUP_FORMAT = 'joy-sqlite-pre-migration-backup-v1' as const;
export const PRE_MIGRATION_BACKUP_MANIFEST_VERSION = 1 as const;
export const PRE_MIGRATION_BACKUP_DB_FILENAME = 'snapshot.sqlite' as const;
export const PRE_MIGRATION_BACKUP_MANIFEST_FILENAME = 'backup-manifest.json' as const;

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const SQLITE_HEADER_BYTES = 100;
const MAX_BACKUP_MANIFEST_BYTES = 1024 * 1024;
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;
const PUBLISH_LOCK_FILENAME = '.joy-backup-publish.lock' as const;

export type SqliteBackupErrorCode =
  | 'BACKUP_INVALID_INPUT'
  | 'BACKUP_UNSAFE_PATH'
  | 'BACKUP_SOURCE_MISSING'
  | 'BACKUP_SOURCE_INVALID'
  | 'BACKUP_SOURCE_WAL_SHM_MISSING'
  | 'BACKUP_TARGET_EXISTS'
  | 'BACKUP_TARGET_BUSY'
  | 'BACKUP_WRITE_FAILED'
  | 'BACKUP_INCOMPLETE'
  | 'BACKUP_MANIFEST_INVALID'
  | 'BACKUP_CHECKSUM_MISMATCH'
  | 'BACKUP_SIZE_MISMATCH'
  | 'BACKUP_INTEGRITY_FAILED'
  | 'BACKUP_DURABILITY_UNSUPPORTED'
  | 'BACKUP_DURABILITY_FAILED';

/** Typed, fail-closed error thrown when creating or verifying a pre-migration SQLite backup. */
export class SqliteBackupError extends Error {
  readonly code: SqliteBackupErrorCode;
  readonly artifactPath?: string;

  constructor(
    code: SqliteBackupErrorCode,
    message: string,
    options?: { readonly artifactPath?: string; readonly cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SqliteBackupError';
    this.code = code;
    if (options?.artifactPath !== undefined) {
      this.artifactPath = options.artifactPath;
    }
  }
}

export interface SqliteBackupArtifactRecord {
  readonly role: 'sqlite-database';
  readonly relativePath: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface SqliteBackupManifest {
  readonly format: typeof PRE_MIGRATION_BACKUP_FORMAT;
  readonly version: typeof PRE_MIGRATION_BACKUP_MANIFEST_VERSION;
  readonly createdAt: string;
  readonly source: {
    readonly fileName: string;
    readonly journalMode: string;
    readonly pageCount: number;
    readonly pageSize: number;
    readonly hadWalFile: boolean;
    readonly walBytes: number;
  };
  readonly artifacts: readonly SqliteBackupArtifactRecord[];
}

export interface CreatePreMigrationSqliteBackupOptions {
  readonly sourceDbPath: string;
  readonly backupDir: string;
  /** Existing artifacts are always preserved; use a fresh directory even when set. */
  readonly overwrite?: boolean;
  readonly busyTimeoutMs?: number;
  /** Optional lifecycle hook invoked after staging & verification and before target publication. */
  readonly beforePublish?: (context: {
    readonly backupDir: string;
    readonly stageDir: string;
    readonly snapshotDbPath: string;
    readonly manifestPath: string;
  }) => Promise<void> | void;
  /** Optional lifecycle hook invoked after snapshot.sqlite is published and before backup-manifest.json is published. */
  readonly afterSnapshotPublish?: (context: {
    readonly backupDir: string;
    readonly snapshotDbPath: string;
    readonly manifestPath: string;
  }) => Promise<void> | void;
}

export interface PreMigrationSqliteBackupResult {
  readonly backupDir: string;
  readonly snapshotDbPath: string;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly manifest: SqliteBackupManifest;
  readonly pagesTransferred: number;
}

export interface VerifyPreMigrationSqliteBackupOptions {
  readonly expectedManifestSha256?: string;
  /** Test hook after the first artifact hash, before SQLite opens the path. */
  readonly afterArtifactHash?: (context: { readonly artifactPath: string }) => void;
}

export interface VerifiedPreMigrationSqliteBackup {
  readonly backupDir: string;
  readonly snapshotDbPath: string;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly manifest: SqliteBackupManifest;
  readonly pageCount: number;
}

/**
 * Create a WAL-safe pre-migration SQLite snapshot in `backupDir` along with a SHA-256 manifest.
 *
 * The source database is opened read-only and never checkpointed or modified.
 */
export async function createPreMigrationSqliteBackup(
  options: CreatePreMigrationSqliteBackupOptions,
): Promise<PreMigrationSqliteBackupResult> {
  const sourceDbPath = normalizeInputPath(options.sourceDbPath, 'sourceDbPath');
  const backupDir = normalizeInputPath(options.backupDir, 'backupDir');
  const busyTimeoutMs = normalizeBusyTimeout(options.busyTimeoutMs);

  const sourceSidecar = inspectSourceDatabase(sourceDbPath);
  prepareBackupDirectory(sourceDbPath, backupDir);

  const finalDbPath = join(backupDir, PRE_MIGRATION_BACKUP_DB_FILENAME);
  const finalManifestPath = join(backupDir, PRE_MIGRATION_BACKUP_MANIFEST_FILENAME);
  const publishLock = acquireBackupPublishLock(backupDir);
  let keepPublishLockOnExit = false;
  let stageDir: string | undefined;
  let stageIdentity: { readonly dev: bigint; readonly ino: bigint } | undefined;

  try {
    assertSafePublishTargets(finalDbPath, finalManifestPath);

    stageDir = mkdtempSync(join(backupDir, '.joy-backup-stage-'));
    const stageStat = lstatSync(stageDir, { bigint: true });
    stageIdentity = { dev: stageStat.dev, ino: stageStat.ino };
    const stagedDbPath = join(stageDir, PRE_MIGRATION_BACKUP_DB_FILENAME);
    const stagedManifestPath = join(stageDir, PRE_MIGRATION_BACKUP_MANIFEST_FILENAME);

    const { journalMode, pageSize, pagesTransferred } = await copySourceViaOnlineBackup(
      sourceDbPath,
      stagedDbPath,
      busyTimeoutMs,
    );
    fsyncExistingFile(stagedDbPath);
    const snapshotFile = inspectSnapshot(stagedDbPath, 'BACKUP_WRITE_FAILED');

    const manifest: SqliteBackupManifest = {
      format: PRE_MIGRATION_BACKUP_FORMAT,
      version: PRE_MIGRATION_BACKUP_MANIFEST_VERSION,
      createdAt: new Date().toISOString(),
      source: {
        fileName: basenameOf(sourceDbPath),
        journalMode,
        pageCount: snapshotFile.pageCount,
        pageSize,
        hadWalFile: sourceSidecar.hadWalFile,
        walBytes: sourceSidecar.walBytes,
      },
      artifacts: [
        {
          role: 'sqlite-database',
          relativePath: PRE_MIGRATION_BACKUP_DB_FILENAME,
          sha256: snapshotFile.sha256,
          bytes: snapshotFile.bytes,
        },
      ],
    };

    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    writeAndSyncFile(stagedManifestPath, manifestBytes);
    const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');

    const stagedDbIdentity = captureFileIdentity(stagedDbPath, 'BACKUP_WRITE_FAILED');
    const stagedManifestIdentity = captureFileIdentity(stagedManifestPath, 'BACKUP_WRITE_FAILED');

    if (options.beforePublish !== undefined) {
      await options.beforePublish({
        backupDir,
        stageDir,
        snapshotDbPath: finalDbPath,
        manifestPath: finalManifestPath,
      });
    }

    assertSafePublishTargets(finalDbPath, finalManifestPath);
    linkExclusiveOrThrow(stagedDbPath, finalDbPath, backupDir);
    // Once any final artifact exists, retain the lock on failure; never delete a
    // pathname that another process could have replaced since an identity check.
    keepPublishLockOnExit = true;

    if (options.afterSnapshotPublish !== undefined) {
      await options.afterSnapshotPublish({
        backupDir,
        snapshotDbPath: finalDbPath,
        manifestPath: finalManifestPath,
      });
    }

    const currentSnapshot = lstatBigIntOrNull(finalDbPath);
    if (
      currentSnapshot === null ||
      currentSnapshot.isSymbolicLink() ||
      !currentSnapshot.isFile() ||
      !sameRegularFileIdentity(identityFromBigIntStats(currentSnapshot), stagedDbIdentity)
    ) {
      throw new SqliteBackupError(
        'BACKUP_TARGET_BUSY',
        `Backup snapshot "${finalDbPath}" changed during publication; refusing publication.`,
        { artifactPath: finalDbPath },
      );
    }
    inspectSnapshot(finalDbPath, 'BACKUP_INTEGRITY_FAILED', snapshotFile);
    readAndVerifyManifest(stagedManifestPath, manifestSha256);
    if (
      !sameRegularFileIdentity(
        captureFileIdentity(stagedManifestPath, 'BACKUP_WRITE_FAILED'),
        stagedManifestIdentity,
      )
    ) {
      throw new SqliteBackupError(
        'BACKUP_TARGET_BUSY',
        `Backup manifest "${stagedManifestPath}" changed during publication; refusing publication.`,
        { artifactPath: stagedManifestPath },
      );
    }
    linkExclusiveOrThrow(stagedManifestPath, finalManifestPath, backupDir);
    keepPublishLockOnExit = false;

    return {
      backupDir,
      snapshotDbPath: finalDbPath,
      manifestPath: finalManifestPath,
      manifestSha256,
      manifest,
      pagesTransferred,
    };
  } catch (error) {
    if (error instanceof SqliteBackupError) throw error;
    throw new SqliteBackupError(
      'BACKUP_WRITE_FAILED',
      `Failed to create pre-migration SQLite backup in "${backupDir}": ${(error as Error).message}`,
      { artifactPath: backupDir, cause: error },
    );
  } finally {
    if (stageDir !== undefined) {
      try {
        const current = lstatSync(stageDir, { bigint: true });
        const realStage = realpathSync(stageDir);
        const realBackup = realpathSync(backupDir);
        const normalize = (path: string) =>
          process.platform === 'win32' ? path.toLowerCase() : path;
        if (
          stageIdentity !== undefined &&
          stageIdentity.dev !== 0n &&
          stageIdentity.ino !== 0n &&
          current.isDirectory() &&
          !current.isSymbolicLink() &&
          current.dev === stageIdentity.dev &&
          current.ino === stageIdentity.ino &&
          normalize(dirname(realStage)) === normalize(realBackup)
        ) {
          rmSync(realStage, { recursive: true, force: true });
        }
      } catch {
        // Best-effort stage cleanup.
      }
    }
    if (!keepPublishLockOnExit) {
      publishLock.release();
    }
  }
}

/**
 * Verify a pre-migration backup directory using its SHA-256 manifest and SQLite integrity check.
 *
 * Never opens or mutates the source database.
 */
export function verifyPreMigrationSqliteBackup(
  backupDirInput: string,
  options: VerifyPreMigrationSqliteBackupOptions = {},
): VerifiedPreMigrationSqliteBackup {
  const backupDir = normalizeInputPath(backupDirInput, 'backupDir');
  if (
    options.expectedManifestSha256 !== undefined &&
    !SHA256_HEX_RE.test(options.expectedManifestSha256)
  ) {
    throw new SqliteBackupError(
      'BACKUP_INVALID_INPUT',
      'expectedManifestSha256 must be a 64-character lowercase SHA-256 hex digest.',
    );
  }

  const dirStats = lstatOrNull(backupDir);
  if (dirStats === null) {
    throw new SqliteBackupError(
      'BACKUP_INCOMPLETE',
      `Backup directory "${backupDir}" does not exist.`,
      { artifactPath: backupDir },
    );
  }
  if (dirStats.isSymbolicLink()) {
    throw new SqliteBackupError(
      'BACKUP_UNSAFE_PATH',
      `Backup directory "${backupDir}" cannot be a symbolic link.`,
      { artifactPath: backupDir },
    );
  }
  if (!dirStats.isDirectory()) {
    throw new SqliteBackupError(
      'BACKUP_INVALID_INPUT',
      `Backup path "${backupDir}" is not a directory.`,
      { artifactPath: backupDir },
    );
  }

  const publishLockPath = join(backupDir, PUBLISH_LOCK_FILENAME);
  if (lstatOrNull(publishLockPath) !== null) {
    throw new SqliteBackupError(
      'BACKUP_INCOMPLETE',
      `Backup directory "${backupDir}" has an active or interrupted publication lock ("${PUBLISH_LOCK_FILENAME}"); refuse unverified recovery.`,
      { artifactPath: publishLockPath },
    );
  }

  const manifestPath = join(backupDir, PRE_MIGRATION_BACKUP_MANIFEST_FILENAME);
  const { manifest, manifestSha256 } = readAndVerifyManifest(
    manifestPath,
    options.expectedManifestSha256,
  );

  let snapshotDbPath: string | undefined;
  let pageCount = 0;

  for (const artifact of manifest.artifacts) {
    const artifactPath = resolveArtifactPath(backupDir, artifact.relativePath);
    const stat = lstatOrNull(artifactPath);
    if (stat === null) {
      throw new SqliteBackupError(
        'BACKUP_INCOMPLETE',
        `Backup artifact "${artifact.relativePath}" is missing; recovery cannot proceed.`,
        { artifactPath },
      );
    }
    if (stat.isSymbolicLink()) {
      throw new SqliteBackupError(
        'BACKUP_UNSAFE_PATH',
        `Backup artifact "${artifact.relativePath}" cannot be a symbolic link.`,
        { artifactPath },
      );
    }
    if (!stat.isFile()) {
      throw new SqliteBackupError(
        'BACKUP_INCOMPLETE',
        `Backup artifact "${artifact.relativePath}" is not a regular file.`,
        { artifactPath },
      );
    }

    if (artifact.role === 'sqlite-database') {
      assertNoUnexpectedSidecars(artifactPath);
      const checked = inspectSnapshot(
        artifactPath,
        'BACKUP_INTEGRITY_FAILED',
        artifact,
        options.afterArtifactHash,
      );
      if (checked.pageCount !== manifest.source.pageCount) {
        throw new SqliteBackupError(
          'BACKUP_INTEGRITY_FAILED',
          `Backup SQLite page count (${checked.pageCount}) does not match manifest (${manifest.source.pageCount}).`,
          { artifactPath },
        );
      }
      snapshotDbPath = artifactPath;
      pageCount = checked.pageCount;
    }
  }

  if (snapshotDbPath === undefined) {
    throw new SqliteBackupError(
      'BACKUP_MANIFEST_INVALID',
      'Backup manifest does not declare a sqlite-database artifact.',
      { artifactPath: manifestPath },
    );
  }

  return {
    backupDir,
    snapshotDbPath,
    manifestPath,
    manifestSha256,
    manifest,
    pageCount,
  };
}

/**
 * Require OS-acknowledged file and directory syncs before modifying a legacy source.
 * A content verification alone does not persist directory entries. Accepts either
 * an unambiguous ext4/XFS Linux root filesystem with no intervening mounts OR a
 * qualified local fixed Windows NTFS volume with no symlinks/junctions/aliases;
 * all other hosts or layouts fail closed.
 */
export function syncVerifiedPreMigrationBackupForFence(
  backup: VerifiedPreMigrationSqliteBackup,
): void {
  const unsupported = (reason: string): never => {
    throw new SqliteBackupError(
      'BACKUP_DURABILITY_UNSUPPORTED',
      `Backup directory durability is unsupported: ${reason}`,
      { artifactPath: backup.backupDir },
    );
  };
  if (process.platform === 'win32') {
    syncVerifiedWindowsNtfsBackup(backup, unsupported);
    return;
  }
  if (
    process.platform !== 'linux' ||
    typeof constants.O_DIRECTORY !== 'number' ||
    constants.O_DIRECTORY === 0 ||
    typeof constants.O_NOFOLLOW !== 'number' ||
    constants.O_NOFOLLOW === 0
  ) {
    unsupported(`no qualified directory-sync implementation for ${process.platform}.`);
  }

  const handles: number[] = [];
  let failure: unknown;
  let failed = false;
  try {
    const mountInfo = readFileSync('/proc/self/mountinfo', 'utf8');
    const paths = [backup.backupDir, backup.snapshotDbPath, backup.manifestPath];
    const fsType = requireSingleLinuxRootMount(mountInfo, paths, unsupported);
    if (realpathSync(backup.backupDir) !== backup.backupDir) {
      unsupported('the backup path contains a symbolic link or alias.');
    }

    const directories: Array<{ path: string; fd: number; stat: BigIntStats }> = [];
    let path = backup.backupDir;
    let openPath = path;
    while (true) {
      const fd = openSync(
        openPath,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      handles.push(fd);
      const stat = fstatSync(fd, { bigint: true });
      if (
        !stat.isDirectory() ||
        stat.dev === 0n ||
        stat.ino === 0n ||
        statfsSync(`/proc/self/fd/${fd}`, { bigint: true }).type !== fsType
      ) {
        unsupported(`cannot qualify the directory filesystem at "${path}".`);
      }
      directories.push({ path, fd, stat });
      const parent = dirname(path);
      if (parent === path) break;
      openPath = `/proc/self/fd/${fd}/..`;
      path = parent;
    }

    const rootDevice = directories[directories.length - 1]!.stat.dev;
    if (directories.some((entry) => entry.stat.dev !== rootDevice)) {
      unsupported('the backup path crosses a filesystem boundary.');
    }
    const backupFd = directories[0]!.fd;
    const files: Array<{ path: string; fd: number; stat: BigIntStats }> = [];
    for (const filePath of [backup.snapshotDbPath, backup.manifestPath]) {
      if (dirname(filePath) !== backup.backupDir)
        unsupported('an artifact is outside the backup directory.');
      const fd = openSync(
        `/proc/self/fd/${backupFd}/${basename(filePath)}`,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      handles.push(fd);
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.dev !== rootDevice || stat.ino === 0n) {
        unsupported(`cannot qualify backup artifact "${filePath}".`);
      }
      files.push({ path: filePath, fd, stat });
    }

    const assertUnchanged = () => {
      if (
        realpathSync(backup.backupDir) !== backup.backupDir ||
        readFileSync('/proc/self/mountinfo', 'utf8') !== mountInfo
      ) {
        throw new Error('Backup path or mount table changed during directory sync.');
      }
      for (const entry of [...directories, ...files]) {
        const named = lstatSync(entry.path, { bigint: true });
        const opened = fstatSync(entry.fd, { bigint: true });
        const same = (stat: BigIntStats) =>
          stat.dev === entry.stat.dev &&
          stat.ino === entry.stat.ino &&
          stat.birthtimeNs === entry.stat.birthtimeNs &&
          stat.mtimeNs === entry.stat.mtimeNs &&
          stat.ctimeNs === entry.stat.ctimeNs &&
          stat.size === entry.stat.size;
        if (named.isSymbolicLink() || !same(named) || !same(opened)) {
          throw new Error(`Backup path "${entry.path}" changed during directory sync.`);
        }
      }
    };
    const reverify = () => {
      const verified = verifyPreMigrationSqliteBackup(backup.backupDir, {
        expectedManifestSha256: backup.manifestSha256,
      });
      if (
        verified.snapshotDbPath !== backup.snapshotDbPath ||
        verified.manifestPath !== backup.manifestPath
      ) {
        throw new Error('Verified backup paths changed during directory sync.');
      }
      assertUnchanged();
    };

    reverify();
    for (const entry of files) fsyncSync(entry.fd);
    // Bottom-up includes the backup directory's own name and any new ancestors.
    for (const entry of directories) fsyncSync(entry.fd);
    reverify();
    for (const entry of files) fsyncSync(entry.fd);
    assertUnchanged();
  } catch (error) {
    failed = true;
    failure = error;
  } finally {
    for (const fd of handles.reverse()) {
      try {
        closeSync(fd);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
  }
  if (failed) {
    if (failure instanceof SqliteBackupError) throw failure;
    throw new SqliteBackupError(
      'BACKUP_DURABILITY_FAILED',
      `Cannot establish backup directory sync: ${(failure as Error)?.message ?? String(failure)}`,
      { artifactPath: backup.backupDir, cause: failure },
    );
  }
}

export interface WindowsVolumeQualification {
  readonly FileSystem?: string;
  readonly DriveType?: number;
}

/** @internal Qualify Windows volume metadata for durable backup sync. */
export function requireQualifiedWindowsNtfsVolume(
  targetPath: string,
  unsupported: (reason: string) => never,
  lookupVolume?: (deviceId: string) => WindowsVolumeQualification | undefined,
): string {
  const resolved = resolve(targetPath);
  const drive = parse(resolved).root;
  if (!/^[A-Za-z]:\\$/u.test(drive)) {
    return unsupported(`backup path "${targetPath}" is not on a local drive letter volume.`);
  }
  const device = drive.slice(0, 2).toUpperCase();
  let volume: WindowsVolumeQualification | undefined;
  try {
    volume = lookupVolume
      ? lookupVolume(device)
      : (JSON.parse(
          execFileSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${device}'" | Select-Object FileSystem,DriveType | ConvertTo-Json -Compress`,
            ],
            { encoding: 'utf8', timeout: 10_000 },
          ),
        ) as WindowsVolumeQualification);
  } catch (error) {
    return unsupported(`cannot inspect Windows volume "${device}": ${(error as Error).message}`);
  }
  if (volume?.DriveType !== 3 || volume.FileSystem !== 'NTFS') {
    return unsupported(
      `Windows volume "${device}" (${String(volume?.FileSystem ?? 'unknown')}, driveType=${String(volume?.DriveType ?? 'unknown')}) is not a local fixed NTFS filesystem.`,
    );
  }
  return device;
}

function sameWindowsCanonicalPath(actual: string, expected: string): boolean {
  return actual.toLowerCase() === resolve(expected).toLowerCase();
}

function syncVerifiedWindowsNtfsBackup(
  backup: VerifiedPreMigrationSqliteBackup,
  unsupported: (reason: string) => never,
): void {
  const resolvedBackupDir = resolve(backup.backupDir);
  try {
    if (!sameWindowsCanonicalPath(realpathSync.native(resolvedBackupDir), resolvedBackupDir)) {
      unsupported('the backup path contains a symbolic link, junction, or path alias.');
    }
  } catch (error) {
    if (error instanceof SqliteBackupError) throw error;
    unsupported(`cannot resolve canonical backup directory: ${(error as Error).message}`);
  }

  requireQualifiedWindowsNtfsVolume(resolvedBackupDir, unsupported);

  const handles: number[] = [];
  let failure: unknown;
  let failed = false;
  try {
    const ancestorStats: Array<{ path: string; stat: BigIntStats }> = [];
    const syncDirectories: Array<{ path: string; fd: number; stat: BigIntStats }> = [];
    let current = resolvedBackupDir;
    let stopSyncWalk = false;
    while (true) {
      const stat = lstatSync(current, { bigint: true });
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        stat.dev === 0n ||
        stat.ino === 0n ||
        !sameWindowsCanonicalPath(realpathSync.native(current), current)
      ) {
        unsupported(
          `the backup directory path contains an unqualified directory or reparse point at "${current}".`,
        );
      }
      ancestorStats.push({ path: current, stat });
      if (!stopSyncWalk) {
        try {
          const fd = openSync(current, constants.O_RDWR);
          handles.push(fd);
          const fdStat = fstatSync(fd, { bigint: true });
          if (!fdStat.isDirectory() || fdStat.dev !== stat.dev || fdStat.ino !== stat.ino) {
            unsupported(`backup directory handle identity mismatch at "${current}".`);
          }
          syncDirectories.push({ path: current, fd, stat: fdStat });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (current === resolvedBackupDir || (code !== 'EPERM' && code !== 'EACCES')) {
            throw error;
          }
          // Pre-existing system ancestor roots (e.g., C:\Users, C:\) deny O_RDWR to standard users;
          // backupDir and newly created ancestors beneath it were already opened and synced.
          stopSyncWalk = true;
        }
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }

    if (syncDirectories.length === 0) {
      unsupported('backup directory could not be opened for Windows flush.');
    }
    const rootDevice = ancestorStats[ancestorStats.length - 1]!.stat.dev;
    if (ancestorStats.some((entry) => entry.stat.dev !== rootDevice)) {
      unsupported('the backup path crosses a Windows volume boundary.');
    }

    const files: Array<{ path: string; fd: number; stat: BigIntStats }> = [];
    for (const filePath of [backup.snapshotDbPath, backup.manifestPath]) {
      const resolvedFile = resolve(filePath);
      if (dirname(resolvedFile) !== resolvedBackupDir) {
        unsupported('an artifact is outside the backup directory.');
      }
      const named = lstatSync(resolvedFile, { bigint: true });
      if (
        named.isSymbolicLink() ||
        !named.isFile() ||
        !sameWindowsCanonicalPath(realpathSync.native(resolvedFile), resolvedFile)
      ) {
        unsupported(`backup artifact "${filePath}" is not a canonical regular file.`);
      }
      const fd = openSync(resolvedFile, constants.O_RDWR);
      handles.push(fd);
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.dev !== rootDevice || stat.ino === 0n) {
        unsupported(`cannot qualify backup artifact "${filePath}".`);
      }
      files.push({ path: resolvedFile, fd, stat });
    }

    const assertUnchanged = () => {
      if (!sameWindowsCanonicalPath(realpathSync.native(resolvedBackupDir), resolvedBackupDir)) {
        throw new Error('Backup path canonical target changed during directory sync.');
      }
      // Owned targets (backupDir + backup files) must not change timestamps, size, or identity;
      // shared ancestor directories (e.g. %TEMP%) must keep stable inode/dev/birthtime/canonical path.
      const strictEntries = [syncDirectories[0]!, ...files];
      for (const entry of strictEntries) {
        const named = lstatSync(entry.path, { bigint: true });
        const opened = fstatSync(entry.fd, { bigint: true });
        const same = (stat: BigIntStats) =>
          stat.dev === entry.stat.dev &&
          stat.ino === entry.stat.ino &&
          stat.birthtimeNs === entry.stat.birthtimeNs &&
          stat.mtimeNs === entry.stat.mtimeNs &&
          stat.ctimeNs === entry.stat.ctimeNs &&
          stat.size === entry.stat.size;
        if (named.isSymbolicLink() || !same(named) || !same(opened)) {
          throw new Error(`Backup path "${entry.path}" changed during directory sync.`);
        }
      }
      for (const entry of syncDirectories.slice(1)) {
        const named = lstatSync(entry.path, { bigint: true });
        const opened = fstatSync(entry.fd, { bigint: true });
        const sameDirIdentity = (stat: BigIntStats) =>
          stat.isDirectory() &&
          stat.dev === entry.stat.dev &&
          stat.ino === entry.stat.ino &&
          stat.birthtimeNs === entry.stat.birthtimeNs;
        if (named.isSymbolicLink() || !sameDirIdentity(named) || !sameDirIdentity(opened)) {
          throw new Error(
            `Backup ancestor "${entry.path}" changed identity during directory sync.`,
          );
        }
      }
    };
    const reverify = () => {
      const verified = verifyPreMigrationSqliteBackup(backup.backupDir, {
        expectedManifestSha256: backup.manifestSha256,
      });
      if (
        resolve(verified.snapshotDbPath) !== resolve(backup.snapshotDbPath) ||
        resolve(verified.manifestPath) !== resolve(backup.manifestPath)
      ) {
        throw new Error('Verified backup paths changed during directory sync.');
      }
      assertUnchanged();
    };

    reverify();
    for (const entry of files) fsyncSync(entry.fd);
    for (const entry of syncDirectories) fsyncSync(entry.fd);
    reverify();
    for (const entry of files) fsyncSync(entry.fd);
    assertUnchanged();
  } catch (error) {
    failed = true;
    failure = error;
  } finally {
    for (const fd of handles.reverse()) {
      try {
        closeSync(fd);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
  }
  if (failed) {
    if (failure instanceof SqliteBackupError) throw failure;
    throw new SqliteBackupError(
      'BACKUP_DURABILITY_FAILED',
      `Cannot establish Windows NTFS backup durability sync: ${(failure as Error)?.message ?? String(failure)}`,
      { artifactPath: backup.backupDir, cause: failure },
    );
  }
}

/** @internal Parse Linux mount metadata; successful parsing is not a durability receipt. */
export function requireSingleLinuxRootMount(
  mountInfo: string,
  paths: readonly string[],
  unsupported: (reason: string) => never,
): bigint {
  const roots: Array<{ root: string; type: string }> = [];
  const unescapeMountPath = (value: string) => {
    if (/\\(?!040|011|012|134)/u.test(value)) {
      return unsupported('the Linux mount table contains an invalid path escape.');
    }
    return value.replace(/\\(040|011|012|134)/gu, (_match, octal: string) =>
      String.fromCharCode(parseInt(octal, 8)),
    );
  };
  for (const line of mountInfo.split('\n')) {
    if (line.length === 0) continue;
    const parts = line.split(' - ');
    const fields = parts[0]?.split(' ');
    const type = parts[1]?.split(' ')[0];
    if (parts.length !== 2 || fields === undefined || fields.length < 6 || !type) {
      return unsupported('the Linux mount table cannot be interpreted.');
    }
    const root = unescapeMountPath(fields[3]!);
    const mountPoint = unescapeMountPath(fields[4]!);
    if (!root.startsWith('/') || !mountPoint.startsWith('/')) {
      return unsupported('the Linux mount table contains a non-absolute path.');
    }
    if (mountPoint === '/') roots.push({ root, type });
    else if (paths.some((path) => path === mountPoint || path.startsWith(`${mountPoint}/`))) {
      return unsupported(`the backup path crosses mount point "${mountPoint}".`);
    }
  }
  if (roots.length !== 1 || roots[0]!.root !== '/') {
    return unsupported('the root filesystem is not an unambiguous filesystem root.');
  }
  if (roots[0]!.type === 'ext4') return 0xef53n;
  if (roots[0]!.type === 'xfs') return 0x58465342n;
  return unsupported(`the root filesystem "${roots[0]!.type}" is not qualified.`);
}

function normalizeInputPath(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new SqliteBackupError(
      'BACKUP_INVALID_INPUT',
      `${label} must be a non-empty path without null bytes.`,
    );
  }
  return resolve(value);
}

function normalizeBusyTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_BUSY_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value < 0 || value > 60_000) {
    throw new SqliteBackupError(
      'BACKUP_INVALID_INPUT',
      'busyTimeoutMs must be a safe integer between 0 and 60000.',
    );
  }
  return value;
}

function basenameOf(filePath: string): string {
  const normalized = filePath.replaceAll('\\', '/');
  const index = normalized.lastIndexOf('/');
  return index === -1 ? normalized : normalized.slice(index + 1);
}

function lstatOrNull(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function lstatBigIntOrNull(targetPath: string): BigIntStats | null {
  try {
    return lstatSync(targetPath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

interface RegularFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
  readonly size: bigint;
}

function identityFromBigIntStats(stat: BigIntStats): RegularFileIdentity {
  return {
    dev: stat.dev,
    ino: stat.ino,
    birthtimeNs: stat.birthtimeNs,
    size: stat.size,
  };
}

function sameRegularFileIdentity(a: RegularFileIdentity, b: RegularFileIdentity): boolean {
  if (a.dev === 0n || a.ino === 0n || b.dev === 0n || b.ino === 0n) return false;
  if (a.dev !== b.dev || a.ino !== b.ino || a.size !== b.size) return false;
  if (a.birthtimeNs > 0n && b.birthtimeNs > 0n && a.birthtimeNs !== b.birthtimeNs) return false;
  return true;
}

function captureFileIdentity(
  filePath: string,
  errorCode: 'BACKUP_WRITE_FAILED' | 'BACKUP_UNSAFE_PATH',
): RegularFileIdentity {
  const stat = lstatBigIntOrNull(filePath);
  if (stat === null || stat.isSymbolicLink() || !stat.isFile()) {
    throw new SqliteBackupError(
      errorCode,
      `Backup artifact "${filePath}" is missing or not a regular file.`,
      { artifactPath: filePath },
    );
  }
  return identityFromBigIntStats(stat);
}

function acquireBackupPublishLock(backupDir: string): { readonly release: () => void } {
  const lockPath = join(backupDir, PUBLISH_LOCK_FILENAME);
  const noFollow = (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  let fd: number | undefined;
  let createdByUs = false;
  let preWriteIdentity: RegularFileIdentity | undefined;
  let lockIdentity: RegularFileIdentity;
  try {
    fd = openSync(
      lockPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o600,
    );
    createdByUs = true;
    preWriteIdentity = identityFromBigIntStats(fstatSync(fd, { bigint: true }));
    const token = Buffer.from(
      `joy-backup-publish-lock-v1:${process.pid}:${randomUUID()}\n`,
      'utf8',
    );
    let offset = 0;
    while (offset < token.byteLength) {
      offset += writeSync(fd, token, offset, token.byteLength - offset);
    }
    fsyncSync(fd);
    lockIdentity = identityFromBigIntStats(fstatSync(fd, { bigint: true }));
    closeSync(fd);
    fd = undefined;
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
      fd = undefined;
    }
    if (createdByUs && preWriteIdentity !== undefined) {
      try {
        const current = lstatBigIntOrNull(lockPath);
        if (
          current !== null &&
          !current.isSymbolicLink() &&
          current.isFile() &&
          current.dev === preWriteIdentity.dev &&
          current.ino === preWriteIdentity.ino &&
          current.dev !== 0n &&
          current.ino !== 0n
        ) {
          unlinkSync(lockPath);
        }
      } catch {
        // Best-effort cleanup of our newly created empty/partial lock file.
      }
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new SqliteBackupError(
        'BACKUP_TARGET_BUSY',
        `Backup target "${backupDir}" is locked by an active or interrupted publisher; refusing concurrent or unsafe publication.`,
        { artifactPath: lockPath, cause: error },
      );
    }
    throw new SqliteBackupError(
      'BACKUP_WRITE_FAILED',
      `Failed to acquire exclusive publication lock in "${backupDir}": ${(error as Error).message}`,
      { artifactPath: lockPath, cause: error },
    );
  }

  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      try {
        const current = lstatBigIntOrNull(lockPath);
        if (
          current !== null &&
          !current.isSymbolicLink() &&
          current.isFile() &&
          sameRegularFileIdentity(identityFromBigIntStats(current), lockIdentity)
        ) {
          unlinkSync(lockPath);
        }
      } catch {
        // Best-effort release only for our own verified lock inode.
      }
    },
  };
}

function assertSafePublishTargets(finalDbPath: string, finalManifestPath: string): void {
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const sidecarPath = `${finalDbPath}${suffix}`;
    const sidecarStat = lstatOrNull(sidecarPath);
    if (sidecarStat !== null) {
      throw new SqliteBackupError(
        sidecarStat.isSymbolicLink() ? 'BACKUP_UNSAFE_PATH' : 'BACKUP_INCOMPLETE',
        `Backup target contains unexpected SQLite sidecar "${sidecarPath}"; refusing publication.`,
        { artifactPath: sidecarPath },
      );
    }
  }

  const dbStat = lstatBigIntOrNull(finalDbPath);
  if (dbStat !== null && (dbStat.isSymbolicLink() || !dbStat.isFile())) {
    throw new SqliteBackupError(
      'BACKUP_UNSAFE_PATH',
      `Backup snapshot path "${finalDbPath}" exists and is not a regular file.`,
      { artifactPath: finalDbPath },
    );
  }
  const manifestStat = lstatBigIntOrNull(finalManifestPath);
  if (manifestStat !== null && (manifestStat.isSymbolicLink() || !manifestStat.isFile())) {
    throw new SqliteBackupError(
      'BACKUP_UNSAFE_PATH',
      `Backup manifest path "${finalManifestPath}" exists and is not a regular file.`,
      { artifactPath: finalManifestPath },
    );
  }

  if (dbStat !== null || manifestStat !== null) {
    throw new SqliteBackupError(
      'BACKUP_TARGET_EXISTS',
      `Backup target "${dirname(finalDbPath)}" already contains a snapshot or manifest; choose a fresh directory.`,
      { artifactPath: dirname(finalDbPath) },
    );
  }
}

function linkExclusiveOrThrow(stagedPath: string, finalPath: string, backupDir: string): void {
  try {
    linkSync(stagedPath, finalPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new SqliteBackupError(
        'BACKUP_TARGET_EXISTS',
        `Backup artifact "${finalPath}" already exists (appeared concurrently); refusing to overwrite.`,
        { artifactPath: backupDir, cause: error },
      );
    }
    throw error;
  }
}

function openReadOnlyFlags(): number {
  const noFollow = (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  return constants.O_RDONLY | noFollow;
}

function inspectSourceDatabase(sourceDbPath: string): {
  readonly hadWalFile: boolean;
  readonly walBytes: number;
} {
  const stat = lstatOrNull(sourceDbPath);
  if (stat === null) {
    throw new SqliteBackupError(
      'BACKUP_SOURCE_MISSING',
      `Source SQLite database "${sourceDbPath}" does not exist.`,
      { artifactPath: sourceDbPath },
    );
  }
  if (stat.isSymbolicLink()) {
    throw new SqliteBackupError(
      'BACKUP_UNSAFE_PATH',
      `Source SQLite database "${sourceDbPath}" cannot be a symbolic link.`,
      { artifactPath: sourceDbPath },
    );
  }
  if (!stat.isFile()) {
    throw new SqliteBackupError(
      'BACKUP_SOURCE_INVALID',
      `Source path "${sourceDbPath}" is not a regular file.`,
      { artifactPath: sourceDbPath },
    );
  }

  let hadWalFile = false;
  let walBytes = 0;
  let hasShmFile = false;
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const sidecarPath = `${sourceDbPath}${suffix}`;
    const sidecarStat = lstatOrNull(sidecarPath);
    if (sidecarStat === null) continue;
    if (sidecarStat.isSymbolicLink()) {
      throw new SqliteBackupError(
        'BACKUP_UNSAFE_PATH',
        `Source SQLite sidecar "${sidecarPath}" cannot be a symbolic link.`,
        { artifactPath: sidecarPath },
      );
    }
    if (!sidecarStat.isFile()) {
      throw new SqliteBackupError(
        'BACKUP_SOURCE_INVALID',
        `Source SQLite sidecar "${sidecarPath}" is not a regular file.`,
        { artifactPath: sidecarPath },
      );
    }
    if (suffix === '-wal') {
      hadWalFile = true;
      walBytes = sidecarStat.size;
    } else if (suffix === '-shm') {
      hasShmFile = true;
    }
  }

  if (hadWalFile && !hasShmFile) {
    throw new SqliteBackupError(
      'BACKUP_SOURCE_WAL_SHM_MISSING',
      `Source SQLite WAL database "${sourceDbPath}" has a "-wal" sidecar without a "-shm" shared-memory sidecar; cannot snapshot safely without risking source directory mutation (SQLite would create "-shm").`,
      { artifactPath: `${sourceDbPath}-shm` },
    );
  }

  assertSqliteFileHeader(sourceDbPath, 'BACKUP_SOURCE_INVALID');
  return { hadWalFile, walBytes };
}

function prepareBackupDirectory(sourceDbPath: string, backupDir: string): void {
  const resolvedSourceReal = realpathSync(sourceDbPath);
  const existingBackupStat = lstatOrNull(backupDir);
  if (existingBackupStat !== null) {
    if (existingBackupStat.isSymbolicLink()) {
      throw new SqliteBackupError(
        'BACKUP_UNSAFE_PATH',
        `Backup directory "${backupDir}" cannot be a symbolic link.`,
        { artifactPath: backupDir },
      );
    }
    if (!existingBackupStat.isDirectory()) {
      throw new SqliteBackupError(
        'BACKUP_INVALID_INPUT',
        `Backup path "${backupDir}" exists and is not a directory.`,
        { artifactPath: backupDir },
      );
    }
    if (realpathSync(backupDir) === resolvedSourceReal) {
      throw new SqliteBackupError(
        'BACKUP_UNSAFE_PATH',
        'Backup directory cannot alias the source database.',
        { artifactPath: backupDir },
      );
    }
  } else {
    mkdirSync(backupDir, { recursive: true });
    const createdStat = lstatOrNull(backupDir);
    if (createdStat === null || createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
      throw new SqliteBackupError(
        'BACKUP_UNSAFE_PATH',
        `Backup directory "${backupDir}" could not be verified as a safe directory.`,
        { artifactPath: backupDir },
      );
    }
  }

  const finalDbPath = join(backupDir, PRE_MIGRATION_BACKUP_DB_FILENAME);
  const finalManifestPath = join(backupDir, PRE_MIGRATION_BACKUP_MANIFEST_FILENAME);
  if (
    realpathSync(dirname(finalDbPath)) === dirname(resolvedSourceReal) &&
    basenameOf(finalDbPath) === basenameOf(resolvedSourceReal)
  ) {
    throw new SqliteBackupError(
      'BACKUP_UNSAFE_PATH',
      'Backup snapshot path cannot match the source database path.',
      { artifactPath: finalDbPath },
    );
  }

  const publishLockPath = join(backupDir, PUBLISH_LOCK_FILENAME);
  if (lstatOrNull(publishLockPath) !== null) {
    throw new SqliteBackupError(
      'BACKUP_TARGET_BUSY',
      `Backup target "${backupDir}" is locked by an active or interrupted publisher; refusing concurrent or unsafe publication.`,
      { artifactPath: publishLockPath },
    );
  }

  if (lstatOrNull(finalDbPath) !== null || lstatOrNull(finalManifestPath) !== null) {
    throw new SqliteBackupError(
      'BACKUP_TARGET_EXISTS',
      `Backup target "${backupDir}" already contains a snapshot or manifest; choose a fresh directory.`,
      { artifactPath: backupDir },
    );
  }
}

async function copySourceViaOnlineBackup(
  sourceDbPath: string,
  stagedDbPath: string,
  busyTimeoutMs: number,
): Promise<{
  readonly journalMode: string;
  readonly pageSize: number;
  readonly pagesTransferred: number;
}> {
  let sourceDb: DatabaseSync | undefined;
  try {
    sourceDb = new DatabaseSync(sourceDbPath, { readOnly: true });
    sourceDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    const check = sourceDb.prepare('PRAGMA quick_check').get() as
      { readonly quick_check?: string } | undefined;
    if (check?.quick_check !== 'ok') {
      throw new SqliteBackupError(
        'BACKUP_SOURCE_INVALID',
        `Source SQLite database "${sourceDbPath}" failed PRAGMA quick_check.`,
        { artifactPath: sourceDbPath },
      );
    }
    const pageCountRow = sourceDb.prepare('PRAGMA page_count').get() as
      { readonly page_count?: number } | undefined;
    if (!Number.isSafeInteger(pageCountRow?.page_count) || (pageCountRow?.page_count ?? 0) <= 0) {
      throw new SqliteBackupError(
        'BACKUP_SOURCE_INVALID',
        `Source SQLite database "${sourceDbPath}" has no pages and cannot be backed up.`,
        { artifactPath: sourceDbPath },
      );
    }
    const journalRow = sourceDb.prepare('PRAGMA journal_mode').get() as
      { readonly journal_mode?: string } | undefined;
    const pageSizeRow = sourceDb.prepare('PRAGMA page_size').get() as
      { readonly page_size?: number } | undefined;
    const journalMode =
      typeof journalRow?.journal_mode === 'string' && journalRow.journal_mode.length > 0
        ? journalRow.journal_mode
        : 'unknown';
    const pageSize =
      Number.isSafeInteger(pageSizeRow?.page_size) && (pageSizeRow?.page_size ?? 0) > 0
        ? pageSizeRow!.page_size!
        : 4096;

    let pagesTransferred: number;
    try {
      pagesTransferred = await backup(sourceDb, stagedDbPath);
    } catch (writeError) {
      if (writeError instanceof SqliteBackupError) throw writeError;
      if (isBackupWriteCapacityOrIoError(writeError)) {
        throw new SqliteBackupError(
          'BACKUP_WRITE_FAILED',
          `Failed to write verified backup snapshot to "${stagedDbPath}": ${(writeError as Error).message}. Inspect backup and temporary storage capacity and permissions.`,
          { artifactPath: stagedDbPath, cause: writeError },
        );
      }
      throw writeError;
    }
    return { journalMode, pageSize, pagesTransferred };
  } catch (error) {
    if (error instanceof SqliteBackupError) throw error;
    throw new SqliteBackupError(
      'BACKUP_SOURCE_INVALID',
      `Cannot read source SQLite database "${sourceDbPath}" for backup: ${(error as Error).message}`,
      { artifactPath: sourceDbPath, cause: error },
    );
  } finally {
    if (sourceDb !== undefined) {
      try {
        sourceDb.close();
      } catch {
        // Ignore close errors after read-only snapshot attempt.
      }
    }
  }
}

function assertSqliteFileHeader(
  filePath: string,
  errorCode: 'BACKUP_SOURCE_INVALID' | 'BACKUP_INTEGRITY_FAILED',
): void {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, openReadOnlyFlags());
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size < SQLITE_HEADER_BYTES) {
      throw new SqliteBackupError(
        errorCode,
        `File "${filePath}" is too small (${stats.size} bytes) to be a valid SQLite database.`,
        { artifactPath: filePath },
      );
    }
    const header = Buffer.allocUnsafe(SQLITE_HEADER_BYTES);
    const bytesRead = readSync(fd, header, 0, SQLITE_HEADER_BYTES, 0);
    if (bytesRead !== SQLITE_HEADER_BYTES || !header.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)) {
      throw new SqliteBackupError(
        errorCode,
        `File "${filePath}" does not have a valid SQLite 3 header.`,
        { artifactPath: filePath },
      );
    }
  } catch (error) {
    if (error instanceof SqliteBackupError) throw error;
    throw new SqliteBackupError(
      errorCode,
      `Failed to inspect SQLite header for "${filePath}": ${(error as Error).message}`,
      { artifactPath: filePath, cause: error },
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function verifySnapshotSqliteFile(snapshotDbPath: string): { readonly pageCount: number } {
  assertSqliteFileHeader(snapshotDbPath, 'BACKUP_INTEGRITY_FAILED');
  let db: DatabaseSync | undefined;
  try {
    const immutableUri = `${pathToFileURL(snapshotDbPath).href}?immutable=1`;
    db = new DatabaseSync(immutableUri, { readOnly: true });
    // quick_check does not compare index entries with their table rows.
    const check = db.prepare('PRAGMA integrity_check').get() as
      { readonly integrity_check?: string } | undefined;
    if (check?.integrity_check !== 'ok') {
      throw new SqliteBackupError(
        'BACKUP_INTEGRITY_FAILED',
        `Backup SQLite database "${snapshotDbPath}" failed PRAGMA integrity_check.`,
        { artifactPath: snapshotDbPath },
      );
    }
    const pageCountRow = db.prepare('PRAGMA page_count').get() as
      { readonly page_count?: number } | undefined;
    if (!Number.isSafeInteger(pageCountRow?.page_count) || (pageCountRow?.page_count ?? 0) <= 0) {
      throw new SqliteBackupError(
        'BACKUP_INTEGRITY_FAILED',
        `Backup SQLite database "${snapshotDbPath}" reported an invalid page count.`,
        { artifactPath: snapshotDbPath },
      );
    }
    return { pageCount: pageCountRow!.page_count! };
  } catch (error) {
    if (error instanceof SqliteBackupError) throw error;
    throw new SqliteBackupError(
      'BACKUP_INTEGRITY_FAILED',
      `Backup SQLite database "${snapshotDbPath}" could not be verified: ${(error as Error).message}`,
      { artifactPath: snapshotDbPath, cause: error },
    );
  } finally {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Ignore close error.
      }
    }
  }
}

function inspectSnapshot(
  filePath: string,
  errorCode: 'BACKUP_WRITE_FAILED' | 'BACKUP_INTEGRITY_FAILED',
  expected?: { readonly sha256: string; readonly bytes: number },
  afterHash?: (context: { readonly artifactPath: string }) => void,
): { readonly sha256: string; readonly bytes: number; readonly pageCount: number } {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, openReadOnlyFlags());
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new SqliteBackupError(
        errorCode,
        `Backup artifact "${filePath}" is not a regular file.`,
        { artifactPath: filePath },
      );
    }
    const identity = identityFromBigIntStats(fstatSync(fd, { bigint: true }));
    const assertIdentity = () => {
      const current = lstatBigIntOrNull(filePath);
      if (
        current === null ||
        current.isSymbolicLink() ||
        !current.isFile() ||
        !sameRegularFileIdentity(identity, identityFromBigIntStats(current)) ||
        !sameRegularFileIdentity(
          identity,
          identityFromBigIntStats(fstatSync(fd!, { bigint: true })),
        )
      ) {
        throw new SqliteBackupError(
          errorCode,
          `Backup snapshot "${filePath}" changed during verification.`,
          { artifactPath: filePath },
        );
      }
    };
    assertIdentity();
    const sha256 = hashOpenFile(fd, stats.size, filePath, errorCode);
    if (expected !== undefined && stats.size !== expected.bytes) {
      throw new SqliteBackupError(
        'BACKUP_SIZE_MISMATCH',
        `Backup snapshot "${filePath}" size changed.`,
        { artifactPath: filePath },
      );
    }
    if (expected !== undefined && sha256 !== expected.sha256) {
      throw new SqliteBackupError(
        'BACKUP_CHECKSUM_MISMATCH',
        `Backup snapshot "${filePath}" SHA-256 mismatch.`,
        { artifactPath: filePath },
      );
    }
    afterHash?.({ artifactPath: filePath });
    assertIdentity();
    const checked = verifySnapshotSqliteFile(filePath);
    assertIdentity();
    if (hashOpenFile(fd, stats.size, filePath, errorCode) !== sha256) {
      throw new SqliteBackupError(
        'BACKUP_CHECKSUM_MISMATCH',
        `Backup snapshot "${filePath}" changed during verification.`,
        { artifactPath: filePath },
      );
    }
    assertIdentity();
    return { sha256, bytes: stats.size, pageCount: checked.pageCount };
  } catch (error) {
    if (error instanceof SqliteBackupError) throw error;
    throw new SqliteBackupError(
      errorCode,
      `Failed to read and hash "${filePath}": ${(error as Error).message}`,
      { artifactPath: filePath, cause: error },
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function hashOpenFile(
  fd: number,
  expectedBytes: number,
  filePath: string,
  errorCode: 'BACKUP_WRITE_FAILED' | 'BACKUP_INTEGRITY_FAILED',
): string {
  const hash = createHash('sha256');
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
    if (count === 0) {
      throw new SqliteBackupError(
        errorCode,
        `Unexpected EOF while hashing "${filePath}" at offset ${offset} of ${expectedBytes}.`,
        { artifactPath: filePath },
      );
    }
    hash.update(chunk.subarray(0, count));
    offset += count;
  }
  const extra = Buffer.allocUnsafe(1);
  if (readSync(fd, extra, 0, 1, expectedBytes) !== 0) {
    throw new SqliteBackupError(
      errorCode,
      `File "${filePath}" grew concurrently during SHA-256 verification.`,
      { artifactPath: filePath },
    );
  }
  return hash.digest('hex');
}

function fsyncExistingFile(filePath: string): void {
  const fd = openSync(filePath, constants.O_RDWR);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeAndSyncFile(filePath: string, data: Buffer): void {
  const fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
  try {
    let offset = 0;
    while (offset < data.byteLength) {
      offset += writeSync(fd, data, offset, data.byteLength - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readAndVerifyManifest(
  manifestPath: string,
  expectedManifestSha256: string | undefined,
): { readonly manifest: SqliteBackupManifest; readonly manifestSha256: string } {
  const stat = lstatOrNull(manifestPath);
  if (stat === null) {
    throw new SqliteBackupError(
      'BACKUP_INCOMPLETE',
      `Pre-migration backup manifest "${manifestPath}" is missing; backup cannot be verified.`,
      { artifactPath: manifestPath },
    );
  }
  if (stat.isSymbolicLink()) {
    throw new SqliteBackupError(
      'BACKUP_UNSAFE_PATH',
      `Backup manifest "${manifestPath}" cannot be a symbolic link.`,
      { artifactPath: manifestPath },
    );
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_BACKUP_MANIFEST_BYTES) {
    throw new SqliteBackupError(
      'BACKUP_MANIFEST_INVALID',
      `Backup manifest "${manifestPath}" has invalid file type or size (${stat.size} bytes).`,
      { artifactPath: manifestPath },
    );
  }

  let fd: number | undefined;
  let rawBytes: Buffer;
  try {
    fd = openSync(manifestPath, openReadOnlyFlags());
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.size === 0 || fdStat.size > MAX_BACKUP_MANIFEST_BYTES) {
      throw new SqliteBackupError(
        'BACKUP_MANIFEST_INVALID',
        `Backup manifest "${manifestPath}" changed or has invalid size (${fdStat.size} bytes).`,
        { artifactPath: manifestPath },
      );
    }
    rawBytes = Buffer.allocUnsafe(fdStat.size);
    let offset = 0;
    while (offset < fdStat.size) {
      const read = readSync(fd, rawBytes, offset, fdStat.size - offset, offset);
      if (read === 0) {
        throw new SqliteBackupError(
          'BACKUP_MANIFEST_INVALID',
          `Backup manifest "${manifestPath}" truncated during read.`,
          { artifactPath: manifestPath },
        );
      }
      offset += read;
    }
  } catch (error) {
    if (error instanceof SqliteBackupError) throw error;
    throw new SqliteBackupError(
      'BACKUP_MANIFEST_INVALID',
      `Failed to read backup manifest "${manifestPath}": ${(error as Error).message}`,
      { artifactPath: manifestPath, cause: error },
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }

  const manifestSha256 = createHash('sha256').update(rawBytes).digest('hex');
  if (expectedManifestSha256 !== undefined && manifestSha256 !== expectedManifestSha256) {
    throw new SqliteBackupError(
      'BACKUP_CHECKSUM_MISMATCH',
      `Backup manifest SHA-256 mismatch: expected ${expectedManifestSha256}, got ${manifestSha256}.`,
      { artifactPath: manifestPath },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString('utf8'));
  } catch (error) {
    throw new SqliteBackupError(
      'BACKUP_MANIFEST_INVALID',
      `Backup manifest "${manifestPath}" is not valid JSON.`,
      { artifactPath: manifestPath, cause: error },
    );
  }

  return {
    manifest: parseManifestRecord(parsed, manifestPath),
    manifestSha256,
  };
}

function parseManifestRecord(parsed: unknown, manifestPath: string): SqliteBackupManifest {
  const invalid = (reason: string): never => {
    throw new SqliteBackupError(
      'BACKUP_MANIFEST_INVALID',
      `Invalid backup manifest "${manifestPath}": ${reason}`,
      { artifactPath: manifestPath },
    );
  };

  if (!isPlainObject(parsed)) invalid('root must be an object.');
  const root = parsed as Record<string, unknown>;
  if (root['format'] !== PRE_MIGRATION_BACKUP_FORMAT) invalid('unsupported backup format.');
  if (root['version'] !== PRE_MIGRATION_BACKUP_MANIFEST_VERSION)
    invalid('unsupported manifest version.');
  if (typeof root['createdAt'] !== 'string' || Number.isNaN(Date.parse(root['createdAt']))) {
    invalid('createdAt must be an ISO-8601 timestamp.');
  }
  if (!isPlainObject(root['source'])) invalid('missing source metadata.');
  const source = root['source'] as Record<string, unknown>;
  if (typeof source['fileName'] !== 'string' || source['fileName'].length === 0) {
    invalid('source.fileName must be a non-empty string.');
  }
  if (typeof source['journalMode'] !== 'string' || source['journalMode'].length === 0) {
    invalid('source.journalMode must be a non-empty string.');
  }
  if (!isPositiveSafeInt(source['pageCount']))
    invalid('source.pageCount must be a positive integer.');
  if (!isPositiveSafeInt(source['pageSize']))
    invalid('source.pageSize must be a positive integer.');
  if (typeof source['hadWalFile'] !== 'boolean') invalid('source.hadWalFile must be a boolean.');
  if (!isNonNegativeSafeInt(source['walBytes']))
    invalid('source.walBytes must be a non-negative integer.');

  if (!Array.isArray(root['artifacts']) || root['artifacts'].length !== 1) {
    invalid('artifacts must contain exactly one SQLite database.');
  }
  const seenPaths = new Set<string>();
  const artifacts: SqliteBackupArtifactRecord[] = [];
  for (const item of root['artifacts'] as unknown[]) {
    if (!isPlainObject(item)) return invalid('artifact entry must be an object.');
    const record = item as Record<string, unknown>;
    if (record['role'] !== 'sqlite-database') return invalid('unsupported artifact role.');
    const relativePath = record['relativePath'];
    if (typeof relativePath !== 'string' || relativePath.length === 0) {
      return invalid('artifact.relativePath must be a non-empty string.');
    }
    if (seenPaths.has(relativePath)) return invalid('duplicate artifact relativePath.');
    seenPaths.add(relativePath);
    const sha256 = record['sha256'];
    if (typeof sha256 !== 'string' || !SHA256_HEX_RE.test(sha256)) {
      return invalid('artifact.sha256 must be a 64-character lowercase hex digest.');
    }
    const bytes = record['bytes'];
    if (!isNonNegativeSafeInt(bytes)) {
      return invalid('artifact.bytes must be a non-negative safe integer.');
    }
    artifacts.push({
      role: 'sqlite-database',
      relativePath,
      sha256,
      bytes,
    });
  }

  return {
    format: PRE_MIGRATION_BACKUP_FORMAT,
    version: PRE_MIGRATION_BACKUP_MANIFEST_VERSION,
    createdAt: root['createdAt'] as string,
    source: {
      fileName: source['fileName'] as string,
      journalMode: source['journalMode'] as string,
      pageCount: source['pageCount'] as number,
      pageSize: source['pageSize'] as number,
      hadWalFile: source['hadWalFile'] as boolean,
      walBytes: source['walBytes'] as number,
    },
    artifacts,
  };
}

function resolveArtifactPath(backupDir: string, relativePath: string): string {
  if (
    relativePath.includes('\0') ||
    relativePath.includes('/') ||
    relativePath.includes('\\') ||
    relativePath.includes(':') ||
    relativePath === '.' ||
    relativePath === '..' ||
    isAbsolute(relativePath)
  ) {
    throw new SqliteBackupError(
      'BACKUP_MANIFEST_INVALID',
      `Backup artifact relativePath "${relativePath}" is unsafe.`,
      { artifactPath: relativePath },
    );
  }
  const resolved = resolve(backupDir, relativePath);
  if (dirname(resolved) !== backupDir) {
    throw new SqliteBackupError(
      'BACKUP_MANIFEST_INVALID',
      `Backup artifact relativePath "${relativePath}" escapes the backup directory.`,
      { artifactPath: resolved },
    );
  }
  return resolved;
}

function assertNoUnexpectedSidecars(snapshotDbPath: string): void {
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const sidecarPath = `${snapshotDbPath}${suffix}`;
    const stat = lstatOrNull(sidecarPath);
    if (stat === null) continue;
    if (stat.isSymbolicLink()) {
      throw new SqliteBackupError(
        'BACKUP_UNSAFE_PATH',
        `Unexpected symbolic link SQLite sidecar "${sidecarPath}" found inside backup.`,
        { artifactPath: sidecarPath },
      );
    }
    throw new SqliteBackupError(
      'BACKUP_INCOMPLETE',
      `Unexpected SQLite sidecar "${sidecarPath}" found inside self-contained backup; refuse unverified recovery.`,
      { artifactPath: sidecarPath },
    );
  }
}

/** @internal Classify backup staging write/disk-full errors separately from corrupt source DBs. */
export function isBackupWriteCapacityOrIoError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; errcode?: unknown; message?: unknown };
  const code = typeof candidate.code === 'string' ? candidate.code.toUpperCase() : '';
  if (
    code === 'ENOSPC' ||
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'EROFS' ||
    code === 'EDQUOT' ||
    code === 'EIO'
  ) {
    return true;
  }
  const errcode = typeof candidate.errcode === 'number' ? candidate.errcode : undefined;
  // SQLite extended/primary codes: 8=SQLITE_READONLY, 10=SQLITE_IOERR, 13=SQLITE_FULL (and extended *256+10).
  if (
    errcode === 8 ||
    errcode === 10 ||
    errcode === 13 ||
    (errcode !== undefined && (errcode & 0xff) === 10)
  ) {
    return true;
  }
  const msg = typeof candidate.message === 'string' ? candidate.message.toLowerCase() : '';
  return /\b(database or disk is full|no space left|disk full|disk i\/o error|sqlite_full|sqlite_ioerr|enospc)\b/u.test(
    msg,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
