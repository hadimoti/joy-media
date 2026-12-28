import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  posix,
  relative,
  resolve,
  sep,
  win32,
} from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  folderError,
  MAX_FOLDER_ORIGINAL_BYTES,
  type FolderResult,
} from './project-folder-contract.js';
import type { ProjectDocumentBundle } from './project-package.js';
import {
  rewriteProjectBundleIdentity,
  rewriteProjectDocumentRowIdentity,
  verifyCanonicalProjectIdPositions,
} from './project-bundle-identity.js';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import {
  captureProjectFolderBinding,
  openProjectFolder,
  openProjectFolderDiscover,
  projectFolderName,
  sameCanonicalRealPath,
  sameProjectFolderBinding,
  withProjectFolderOperation,
  type ProjectFolderBinding,
} from './project-folder-store.js';
import {
  readSavedProjectLifecycleFromDatabase,
  SqliteProjectHeadStore,
} from './project-head-store.js';

export interface ProjectFolderLocationInput {
  readonly platform: 'win32' | 'posix';
  readonly configuredRoot?: string;
  readonly isPackaged: boolean;
  readonly developmentOverride?: string;
  readonly documentsDirectory: string;
  readonly homeDirectory: string;
  readonly oneDriveRoots: readonly string[];
}

/** Select a root without creating or touching it. The host supplies OS-known paths. */
export function selectProjectFoldersDirectory(input: ProjectFolderLocationInput): string {
  const path = input.platform === 'win32' ? win32 : posix;
  const fullyQualified = (value: string): boolean =>
    path.isAbsolute(value) && (input.platform !== 'win32' || win32.parse(value).root.length > 1);
  const selected = input.configuredRoot?.trim();
  if (selected) {
    if (!fullyQualified(selected)) throw new Error('Configured project root must be absolute');
    return path.normalize(selected);
  }
  if (!input.isPackaged && input.developmentOverride?.trim()) {
    const value = input.developmentOverride.trim();
    if (!fullyQualified(value)) throw new Error('JOY_PROJECTS_DIR must be absolute');
    return path.normalize(value);
  }
  if (!fullyQualified(input.documentsDirectory) || !fullyQualified(input.homeDirectory))
    throw new Error('Documents and home paths must be absolute');
  const comparable = (value: string): string =>
    input.platform === 'win32' ? value.toLowerCase() : value;
  const documents = comparable(path.normalize(input.documentsDirectory));
  const synced = input.oneDriveRoots
    .filter((root) => root.trim() !== '')
    .some((root) => {
      if (!fullyQualified(root)) return false;
      const relativePath = path.relative(comparable(path.normalize(root)), documents);
      return (
        relativePath === '' ||
        (!path.isAbsolute(relativePath) &&
          relativePath !== '..' &&
          !relativePath.startsWith('..' + path.sep))
      );
    });
  return path.join(synced ? input.homeDirectory : input.documentsDirectory, 'JOY Projects');
}

export interface CanonicalBoundaryResult {
  readonly canonicalRoot: string;
  readonly canonicalPath: string;
  readonly relativePath: string;
}

export interface ValidateBoundaryOptions {
  readonly allowRootSelf?: boolean;
  readonly requireExists?: boolean;
  readonly requireNoNestedSymlinks?: boolean;
  readonly requireJoyprojSuffix?: boolean;
}

export interface RenameProjectFolderOptions {
  readonly projectsRoot: string;
  readonly sourceFolder: string;
  readonly newTitle: string;
  readonly catalogPath?: string;
  readonly expectedProjectId?: string;
  readonly targetFolderName?: string;
  readonly requireCatalogEntry?: boolean;
  readonly renameDirectory?: (from: string, to: string) => void;
}

export interface MoveProjectFolderOptions {
  readonly sourceProjectsRoot: string;
  readonly targetProjectsRoot: string;
  readonly sourceFolder: string;
  readonly catalogPath?: string;
  readonly expectedProjectId?: string;
  readonly targetFolderName?: string;
  readonly requireCatalogEntry?: boolean;
  readonly renameDirectory?: (from: string, to: string) => void;
}

export interface RelocatedProjectFolder {
  readonly projectId: string;
  readonly previousFolder: string;
  readonly folder: string;
  readonly title: string;
  readonly revision: string | null;
  readonly binding: ProjectFolderBinding;
  readonly assetSha256s: readonly string[];
  readonly usedCrossDeviceFallback: boolean;
}

export interface DuplicateProjectFolderOptions {
  readonly sourceProjectsRoot: string;
  readonly targetProjectsRoot?: string;
  readonly sourceFolder: string;
  readonly newTitle: string;
  readonly newProjectId?: string;
  readonly catalogPath?: string;
  readonly expectedSourceProjectId?: string;
}

export interface DuplicatedProjectFolder {
  readonly sourceProjectId: string;
  readonly sourceFolder: string;
  readonly projectId: string;
  readonly folder: string;
  readonly title: string;
  readonly revision: string | null;
  readonly binding: ProjectFolderBinding;
  readonly assetSha256s: readonly string[];
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const HASH_HEX = /^[a-f0-9]{64}$/u;
const VALID_PROJECT_ID = /^[\u0020-\u{10ffff}]{1,256}$/u;

function comparablePath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function hasControlOrBidiOverride(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f) return true;
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return true;
  }
  return false;
}

export function validateProjectFolderSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') return false;
  if (hasControlOrBidiOverride(segment)) return false;
  if (/[<>:"/\\|?*]/u.test(segment)) return false;
  if (/[. ]$/u.test(segment)) return false;
  if (WINDOWS_RESERVED_NAME.test(segment)) return false;
  return true;
}

function splitAndValidateAbsolutePath(
  rawPath: string,
): FolderResult<{ root: string; segments: string[] }> {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 32767) {
    return folderError('invalid-input', 'Path must be a non-empty string');
  }
  if (hasControlOrBidiOverride(rawPath)) {
    return folderError('unsafe-path', 'Path contains forbidden control characters');
  }
  if (process.platform === 'win32') {
    if (!win32.isAbsolute(rawPath)) {
      return folderError('unsafe-path', 'Path must be absolute');
    }
    const parsed = win32.parse(rawPath);
    if (parsed.root.length <= 1) {
      return folderError('unsafe-path', 'Drive-relative Windows paths are not allowed');
    }
    if (rawPath.startsWith('\\\\?\\') || rawPath.startsWith('\\\\.\\')) {
      return folderError('unsafe-path', 'Device namespace paths are not allowed');
    }
    const rest = rawPath.slice(parsed.root.length);
    const trimmedRest = rest.replace(/[\\/]+$/u, '');
    const rawSegments = trimmedRest.length === 0 ? [] : trimmedRest.split(/[\\/]/u);
    for (const seg of rawSegments) {
      if (!validateProjectFolderSegment(seg)) {
        return folderError('unsafe-path', `Unsafe or reserved path segment: ${seg || '<empty>'}`);
      }
    }
    return { ok: true, value: { root: parsed.root, segments: rawSegments } };
  }
  if (!posix.isAbsolute(rawPath)) {
    return folderError('unsafe-path', 'Path must be absolute');
  }
  if (rawPath.includes('\\')) {
    return folderError('unsafe-path', 'POSIX path contains backslash');
  }
  const trimmedRest = rawPath.slice(1).replace(/\/+$/u, '');
  const rawSegments = trimmedRest.length === 0 ? [] : trimmedRest.split('/');
  for (const seg of rawSegments) {
    if (!validateProjectFolderSegment(seg)) {
      return folderError('unsafe-path', `Unsafe or reserved path segment: ${seg || '<empty>'}`);
    }
  }
  return { ok: true, value: { root: '/', segments: rawSegments } };
}

function walkAncestorsNoSymlink(
  root: string,
  segments: readonly string[],
): FolderResult<{ existingAncestor: string; remainingSegments: string[] }> {
  let current = root;
  try {
    const rootStat = lstatSync(current);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return folderError('unsafe-path', 'Filesystem root is not a real directory');
    }
  } catch {
    return folderError('missing', 'Filesystem root is unavailable');
  }
  for (let index = 0; index < segments.length; index++) {
    const seg = segments[index]!;
    const next = join(current, seg);
    let stat;
    try {
      stat = lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return {
          ok: true,
          value: {
            existingAncestor: current,
            remainingSegments: segments.slice(index),
          },
        };
      }
      return folderError('unsafe-path', 'Could not inspect path ancestor safely');
    }
    if (stat.isSymbolicLink()) {
      return folderError('unsafe-path', 'Path contains a symlink or Windows directory junction');
    }
    const isLast = index === segments.length - 1;
    if (!isLast && !stat.isDirectory()) {
      return folderError('unsafe-path', 'Intermediate path segment is not a directory');
    }
    let realNext: string;
    try {
      realNext = realpathSync.native(next);
    } catch {
      return folderError('unsafe-path', 'Could not canonicalize path');
    }
    const isWin32ShortName = process.platform === 'win32' && /~\d+/u.test(seg);
    if (
      !sameCanonicalRealPath(realNext, resolve(next)) &&
      !(isWin32ShortName && sameCanonicalRealPath(dirname(realNext), current))
    ) {
      return folderError(
        'unsafe-path',
        'Path resolves through an unexpected alias or reparse point',
      );
    }
    current = realNext;
  }
  return { ok: true, value: { existingAncestor: current, remainingSegments: [] } };
}

/** Recursively confirm a directory tree contains zero symlinks, junctions, or escaping paths. */
export function assertCanonicalSubtreeSafe(folderRoot: string): FolderResult<true> {
  const parsed = splitAndValidateAbsolutePath(folderRoot);
  if (!parsed.ok) return parsed;
  const walked = walkAncestorsNoSymlink(parsed.value.root, parsed.value.segments);
  if (!walked.ok) return walked;
  if (walked.value.remainingSegments.length > 0) {
    return folderError('missing', 'Directory does not exist');
  }
  const canonicalRoot = walked.value.existingAncestor;
  let rootStat;
  try {
    rootStat = lstatSync(canonicalRoot);
  } catch {
    return folderError('missing', 'Directory does not exist');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return folderError('unsafe-path', 'Target must be a real non-symlink directory');
  }
  const queue: string[] = [canonicalRoot];
  while (queue.length > 0) {
    const dir = queue.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return folderError('io', 'Could not enumerate directory tree');
    }
    for (const entry of entries) {
      if (!validateProjectFolderSegment(entry.name)) {
        return folderError('unsafe-path', `Unsafe entry name in project tree: ${entry.name}`);
      }
      if (entry.isSymbolicLink()) {
        return folderError('unsafe-path', 'Project tree contains a symbolic link or junction');
      }
      const childPath = join(dir, entry.name);
      let childStat;
      try {
        childStat = lstatSync(childPath);
      } catch {
        return folderError('io', 'Could not inspect entry in project tree');
      }
      if (childStat.isSymbolicLink()) {
        return folderError('unsafe-path', 'Project tree contains a symbolic link or junction');
      }
      if (!childStat.isFile() && !childStat.isDirectory()) {
        return folderError('unsafe-path', 'Project tree contains an unsupported special file');
      }
      let realChild: string;
      try {
        realChild = realpathSync.native(childPath);
      } catch {
        return folderError('unsafe-path', 'Could not canonicalize entry in project tree');
      }
      const rel = relative(comparablePath(canonicalRoot), comparablePath(realChild));
      if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
        return folderError('unsafe-path', 'Project entry escapes canonical project root');
      }
      if (childStat.isDirectory()) {
        queue.push(realChild);
      }
    }
  }
  return { ok: true, value: true };
}

/** Validate canonical path confinement inside an authorized root, refusing traversal, symlinks, junctions, and Windows reserved names. */
export function validateProjectFolderBoundaryPath(
  targetPath: string,
  authorizedRoot: string,
  options: ValidateBoundaryOptions = {},
): FolderResult<CanonicalBoundaryResult> {
  const parsedRoot = splitAndValidateAbsolutePath(authorizedRoot);
  if (!parsedRoot.ok) return parsedRoot;
  const walkedRoot = walkAncestorsNoSymlink(parsedRoot.value.root, parsedRoot.value.segments);
  if (!walkedRoot.ok) return walkedRoot;
  if (walkedRoot.value.remainingSegments.length > 0) {
    return folderError('missing', 'Authorized project root does not exist');
  }
  const canonicalRoot = walkedRoot.value.existingAncestor;
  try {
    const rootStat = lstatSync(canonicalRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return folderError('unsafe-path', 'Authorized project root must be a real directory');
    }
  } catch {
    return folderError('missing', 'Authorized project root does not exist');
  }

  const parsedTarget = splitAndValidateAbsolutePath(targetPath);
  if (!parsedTarget.ok) return parsedTarget;
  const walkedTarget = walkAncestorsNoSymlink(parsedTarget.value.root, parsedTarget.value.segments);
  if (!walkedTarget.ok) return walkedTarget;

  const { existingAncestor, remainingSegments } = walkedTarget.value;
  if (options.requireExists === true && remainingSegments.length > 0) {
    return folderError('missing', 'Target project folder does not exist');
  }
  for (const segment of remainingSegments) {
    if (!validateProjectFolderSegment(segment)) {
      return folderError('unsafe-path', `Unsafe target path segment: ${segment}`);
    }
  }
  const canonicalPath =
    remainingSegments.length === 0
      ? existingAncestor
      : join(existingAncestor, ...remainingSegments);

  const rel = relative(comparablePath(canonicalRoot), comparablePath(canonicalPath));
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
    return folderError('unsafe-path', 'Target path escapes the authorized projects root');
  }
  if (options.allowRootSelf !== true && rel === '') {
    return folderError('unsafe-path', 'Target path cannot be the authorized projects root itself');
  }
  if (
    options.requireJoyprojSuffix !== false &&
    !basename(canonicalPath).toLowerCase().endsWith('.joyproj')
  ) {
    return folderError('invalid-input', 'Expected a .joyproj folder name');
  }
  if (remainingSegments.length === 0) {
    try {
      const targetStat = lstatSync(canonicalPath);
      if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
        return folderError('unsafe-path', 'Target folder must be a real directory');
      }
    } catch {
      return folderError('missing', 'Target folder is unavailable');
    }
    if (options.requireNoNestedSymlinks === true) {
      const treeCheck = assertCanonicalSubtreeSafe(canonicalPath);
      if (!treeCheck.ok) return treeCheck;
    }
  }
  const actualRelative = relative(canonicalRoot, canonicalPath);
  return {
    ok: true,
    value: {
      canonicalRoot,
      canonicalPath,
      relativePath: actualRelative,
    },
  };
}

function isSameOrDescendant(candidate: string, ancestor: string): boolean {
  const rel = relative(comparablePath(ancestor), comparablePath(candidate));
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

function existsNoFollow(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

function sha256FileVerified(filePath: string): { readonly sha256: string; readonly bytes: number } {
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Refusing non-regular or symlinked file');
  }
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size !== stat.size) {
      throw new Error('File identity changed while opening');
    }
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      total += read;
      hash.update(chunk.subarray(0, read));
    }
    return { sha256: hash.digest('hex'), bytes: total };
  } finally {
    closeSync(fd);
  }
}

function copyFileVerifiedSync(
  srcFile: string,
  dstFile: string,
): { readonly sha256: string; readonly bytes: number } {
  const sourceStat = lstatSync(srcFile);
  if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    throw new Error('Refusing symlinked source file');
  }
  const inFd = openSync(srcFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const outFd = openSync(dstFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  const srcHash = createHash('sha256');
  let total = 0;
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = readSync(inFd, buf, 0, buf.length, null);
      if (n === 0) break;
      srcHash.update(buf.subarray(0, n));
      let offset = 0;
      while (offset < n) {
        const w = writeSync(outFd, buf, offset, n - offset, null);
        if (w <= 0) throw new Error('Short write during verified copy');
        offset += w;
      }
      total += n;
    }
    fsyncSync(outFd);
  } finally {
    closeSync(outFd);
    closeSync(inFd);
  }
  const expectedSha256 = srcHash.digest('hex');
  const readback = sha256FileVerified(dstFile);
  if (readback.bytes !== total || readback.sha256 !== expectedSha256) {
    throw new Error('Copied file readback checksum mismatch');
  }
  return readback;
}

/**
 * Restores verified file bytes into an existing target file IN-PLACE (`O_WRONLY | O_TRUNC`)
 * so NTFS/ext4 `ino` and `birthtimeNs` file identities remain identical for catalog binding checks.
 */
function restoreFileBytesInPlaceSync(srcFile: string, dstFile: string): void {
  const sourceStat = lstatSync(srcFile);
  if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    throw new Error('Refusing symlinked backup file');
  }
  if (!existsNoFollow(dstFile)) {
    copyFileVerifiedSync(srcFile, dstFile);
    return;
  }
  const targetStat = lstatSync(dstFile);
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    throw new Error('Refusing symlinked restore destination');
  }
  const inFd = openSync(srcFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const outFd = openSync(dstFile, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  const srcHash = createHash('sha256');
  let total = 0;
  try {
    const outStat = fstatSync(outFd);
    if (outStat.ino !== targetStat.ino) {
      throw new Error('Restore destination changed concurrently before in-place restore');
    }
    ftruncateSync(outFd, 0);
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = readSync(inFd, buf, 0, buf.length, null);
      if (n === 0) break;
      srcHash.update(buf.subarray(0, n));
      let offset = 0;
      while (offset < n) {
        const w = writeSync(outFd, buf, offset, n - offset, total + offset);
        if (w <= 0) throw new Error('Short write during in-place restore');
        offset += w;
      }
      total += n;
    }
    fsyncSync(outFd);
  } finally {
    closeSync(outFd);
    closeSync(inFd);
  }
  const expectedSha256 = srcHash.digest('hex');
  const readback = sha256FileVerified(dstFile);
  if (readback.bytes !== total || readback.sha256 !== expectedSha256) {
    throw new Error('In-place restored file checksum mismatch');
  }
}

function copyDirectoryVerifiedSync(srcDir: string, dstDir: string): void {
  const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (!validateProjectFolderSegment(entry.name) || entry.isSymbolicLink()) {
      throw new Error(`Unsafe entry during verified directory copy: ${entry.name}`);
    }
    const srcChild = join(srcDir, entry.name);
    const dstChild = join(dstDir, entry.name);
    const stat = lstatSync(srcChild);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink during copy: ${entry.name}`);
    }
    if (stat.isDirectory()) {
      mkdirSync(dstChild);
      copyDirectoryVerifiedSync(srcChild, dstChild);
    } else if (stat.isFile()) {
      copyFileVerifiedSync(srcChild, dstChild);
    } else {
      throw new Error(`Unsupported file type during copy: ${entry.name}`);
    }
  }
}

interface VerifiedFolderPreflight {
  readonly projectId: string;
  readonly binding: ProjectFolderBinding;
  readonly assetSha256s: readonly string[];
  readonly revision: string | null;
  readonly title: string | null;
  readonly lifecycleState: 'active' | 'trashed' | 'unsupported' | 'missing';
}

async function verifyClosedProjectFolder(
  folderPath: string,
  expectedProjectId?: string,
): Promise<FolderResult<VerifiedFolderPreflight>> {
  const opened =
    expectedProjectId === undefined
      ? await openProjectFolderDiscover(folderPath, 'read-only')
      : await openProjectFolder(folderPath, expectedProjectId, 'read-only');
  if (!opened.ok) return opened;
  const handle = opened.value;
  try {
    const binding = captureProjectFolderBinding(handle);
    if (!binding.ok) return binding;
    const inspected = await withProjectFolderOperation(handle, handle.projectId, false, (db) => {
      const assetRows = db
        .prepare(
          'SELECT asset_id, sha256, bytes, relative_path FROM joy_folder_assets ORDER BY asset_id ASC',
        )
        .all() as Array<{
        readonly asset_id: string;
        readonly sha256: string;
        readonly bytes: number;
        readonly relative_path: string;
      }>;
      const assetSha256s: string[] = [];
      for (const row of assetRows) {
        if (
          !HASH_HEX.test(row.sha256) ||
          !Number.isSafeInteger(row.bytes) ||
          row.bytes < 1 ||
          row.bytes > MAX_FOLDER_ORIGINAL_BYTES ||
          row.relative_path !== `assets/${row.sha256}.bin`
        ) {
          return folderError('damaged', 'Project asset manifest entry is invalid');
        }
        const assetFile = join(handle.root, 'assets', `${row.sha256}.bin`);
        try {
          const verified = sha256FileVerified(assetFile);
          if (verified.bytes !== row.bytes || verified.sha256 !== row.sha256) {
            return folderError('damaged', 'Owned media checksum does not match manifest');
          }
          assetSha256s.push(row.sha256);
        } catch {
          return folderError('damaged', 'Owned media file is missing or unreadable');
        }
      }
      const hasHeads =
        db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_heads'")
          .get() !== undefined;
      let revision: string | null = null;
      let title: string | null = null;
      let lifecycleState: 'active' | 'trashed' | 'unsupported' | 'missing' = 'missing';
      if (hasHeads) {
        const lifecycle = readSavedProjectLifecycleFromDatabase(db, handle.projectId);
        if (lifecycle.kind === 'found') {
          revision = lifecycle.head.revision;
          title = lifecycle.head.bundle.visual.title;
          lifecycleState =
            lifecycle.state === 'active'
              ? 'active'
              : lifecycle.state === 'trashed' || lifecycle.state === 'trashed-changed'
                ? 'trashed'
                : 'unsupported';
        }
      }
      if (title === null) {
        const hasProfile =
          db
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'joy_folder_profile'",
            )
            .get() !== undefined;
        if (hasProfile) {
          const profile = db
            .prepare('SELECT display_name FROM joy_folder_profile WHERE project_id = ?')
            .get(handle.projectId) as { readonly display_name: string } | undefined;
          if (profile?.display_name) title = profile.display_name;
        }
      }
      return {
        ok: true as const,
        value: {
          projectId: handle.projectId,
          binding: binding.value,
          assetSha256s,
          revision,
          title,
          lifecycleState,
        },
      };
    });
    if (!inspected.ok) return inspected;
    return inspected.value;
  } finally {
    await handle.close();
  }
}

function validateTitle(title: string): FolderResult<string> {
  if (typeof title !== 'string') return folderError('invalid-input', 'Title must be a string');
  const trimmed = title.trim();
  if (trimmed.length === 0 || trimmed.length > 255 || hasControlOrBidiOverride(trimmed)) {
    return folderError('invalid-input', 'Project title is invalid');
  }
  return { ok: true, value: trimmed };
}

class WalCheckpointBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WalCheckpointBusyError';
  }
}

function checkpointWalTruncate(db: DatabaseSync): boolean {
  const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
    | { readonly busy?: unknown; readonly log?: unknown; readonly checkpointed?: unknown }
    | undefined;
  return (
    checkpoint !== undefined && checkpoint.busy === 0 && checkpoint.log === checkpoint.checkpointed
  );
}

function updateFolderDisplayTitleInDatabaseFile(
  dbPath: string,
  projectId: string,
  newTitle: string,
): FolderResult<{ readonly revision: string | null }> {
  const db = new DatabaseSync(dbPath);
  let revision: string | null = null;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    const hasHeads =
      db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_heads'")
        .get() !== undefined;
    if (hasHeads) {
      const lifecycle = readSavedProjectLifecycleFromDatabase(db, projectId);
      if (lifecycle.kind === 'found') {
        if (lifecycle.state !== 'active') {
          return folderError(
            'wrong-project',
            'Cannot rename a trashed or unsupported project folder',
          );
        }
        const prevMs = Date.parse(lifecycle.head.bundle.visual.updatedAt);
        const nowMs = Date.now();
        const updatedAt = new Date(
          Number.isFinite(prevMs) ? Math.max(nowMs, prevMs + 1) : nowMs,
        ).toISOString();
        const nextBundle = {
          ...lifecycle.head.bundle,
          visual: {
            ...lifecycle.head.bundle.visual,
            title: newTitle,
            updatedAt,
          },
        };
        const headStore = new SqliteProjectHeadStore({ database: db });
        try {
          const receipt = headStore.commitWithUndo({
            projectId,
            requestKey: `folder-rename-${randomUUID()}`,
            expectedRevision: lifecycle.head.revision,
            policyDigest: 'joy-folder-rename-v1',
            operationDigest: createHash('sha256')
              .update(JSON.stringify({ operation: 'folder.rename', projectId, newTitle }), 'utf8')
              .digest('hex'),
            bundle: nextBundle,
          });
          revision = receipt.resultingRevision;
        } finally {
          headStore.close();
        }
      }
    }
    const hasDocuments =
      db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_documents'")
        .get() !== undefined;
    if (hasDocuments) {
      const docRow = db
        .prepare('SELECT revision_id, document_json FROM project_documents WHERE project_id = ?')
        .get(projectId) as
        { readonly revision_id: string; readonly document_json: string } | undefined;
      if (docRow !== undefined) {
        const parsedDoc = JSON.parse(docRow.document_json) as Record<string, unknown>;
        const updatedDoc = { ...parsedDoc, title: newTitle };
        db.prepare(
          'UPDATE project_documents SET document_json = ?, updated_at = ? WHERE project_id = ?',
        ).run(JSON.stringify(updatedDoc), new Date().toISOString(), projectId);
      }
    }
    db.exec(
      'CREATE TABLE IF NOT EXISTS joy_folder_profile (project_id TEXT PRIMARY KEY NOT NULL, display_name TEXT NOT NULL, updated_at TEXT NOT NULL)',
    );
    db.prepare(
      'INSERT INTO joy_folder_profile (project_id, display_name, updated_at) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET display_name = excluded.display_name, updated_at = excluded.updated_at',
    ).run(projectId, newTitle, new Date().toISOString());

    if (!checkpointWalTruncate(db)) {
      return folderError('busy', 'Project database WAL checkpoint is busy');
    }
    const check = db.prepare('PRAGMA quick_check').get() as
      { readonly quick_check?: string } | undefined;
    if (check?.quick_check !== 'ok') {
      return folderError('damaged', 'Project database failed integrity check after rename');
    }
  } finally {
    db.close();
  }
  return { ok: true, value: { revision } };
}

interface RelocateExecution {
  readonly usedCrossDeviceFallback: boolean;
  readonly rollback: () => void;
  readonly finalizeSourceCleanup: () => void;
}

function relocateDirectoryWithExdevFallback(
  sourceDir: string,
  destinationDir: string,
  stageParent: string,
  renameImpl: (from: string, to: string) => void = renameSync,
): FolderResult<RelocateExecution> {
  if (existsNoFollow(destinationDir)) {
    return folderError('exists', 'Destination project folder already exists');
  }
  try {
    renameImpl(sourceDir, destinationDir);
    return {
      ok: true,
      value: {
        usedCrossDeviceFallback: false,
        rollback: () => {
          if (existsNoFollow(destinationDir) && !existsNoFollow(sourceDir)) {
            renameImpl(destinationDir, sourceDir);
          }
        },
        finalizeSourceCleanup: () => {
          // Same-filesystem rename moved source atomically.
        },
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EXDEV') {
      return folderError('io', 'Could not move project folder');
    }
  }

  const stageDir = mkdtempSync(join(stageParent, '.joy-move-stage-'));
  try {
    copyDirectoryVerifiedSync(sourceDir, stageDir);
    if (existsNoFollow(destinationDir)) {
      rmSync(stageDir, { recursive: true, force: true });
      return folderError('exists', 'Destination project folder already exists');
    }
    renameSync(stageDir, destinationDir);
  } catch {
    try {
      rmSync(stageDir, { recursive: true, force: true });
    } catch {
      /* best-effort stage cleanup */
    }
    try {
      if (existsNoFollow(destinationDir)) rmSync(destinationDir, { recursive: true, force: true });
    } catch {
      /* best-effort rollback */
    }
    return folderError('io', 'Cross-device copy and swap failed; source folder remains intact');
  }
  return {
    ok: true,
    value: {
      usedCrossDeviceFallback: true,
      rollback: () => {
        if (existsNoFollow(destinationDir)) {
          rmSync(destinationDir, { recursive: true, force: true });
        }
      },
      finalizeSourceCleanup: () => {
        rmSync(sourceDir, { recursive: true, force: true });
      },
    },
  };
}

function validateTargetFolderName(name: string): FolderResult<string> {
  if (!validateProjectFolderSegment(name) || !name.toLowerCase().endsWith('.joyproj')) {
    return folderError('unsafe-path', 'Target folder name must be a safe .joyproj directory name');
  }
  return { ok: true, value: name };
}

/** Atomically rename a closed project folder and its display title while keeping UUID, revision history, and catalog synchronized. */
export async function renameProjectFolder(
  options: RenameProjectFolderOptions,
): Promise<FolderResult<RelocatedProjectFolder>> {
  const validTitle = validateTitle(options.newTitle);
  if (!validTitle.ok) return validTitle;
  const title = validTitle.value;

  const sourceBoundary = validateProjectFolderBoundaryPath(
    options.sourceFolder,
    options.projectsRoot,
    {
      requireExists: true,
      requireNoNestedSymlinks: true,
      requireJoyprojSuffix: true,
    },
  );
  if (!sourceBoundary.ok) return sourceBoundary;
  const sourceCanonical = sourceBoundary.value.canonicalPath;
  const rootCanonical = sourceBoundary.value.canonicalRoot;

  const preflight = await verifyClosedProjectFolder(sourceCanonical, options.expectedProjectId);
  if (!preflight.ok) return preflight;
  if (
    preflight.value.lifecycleState === 'trashed' ||
    preflight.value.lifecycleState === 'unsupported'
  ) {
    return folderError('wrong-project', 'Cannot rename a trashed or unsupported project folder');
  }

  const folderName =
    options.targetFolderName ?? projectFolderName(title, preflight.value.projectId);
  const validFolderName = validateTargetFolderName(folderName);
  if (!validFolderName.ok) return validFolderName;

  const destinationCandidate = join(rootCanonical, validFolderName.value);
  const destBoundary = validateProjectFolderBoundaryPath(destinationCandidate, rootCanonical, {
    requireExists: false,
    requireJoyprojSuffix: true,
  });
  if (!destBoundary.ok) return destBoundary;
  const destinationCanonical = destBoundary.value.canonicalPath;
  const sameDirectory = comparablePath(sourceCanonical) === comparablePath(destinationCanonical);
  if (!sameDirectory && isSameOrDescendant(destinationCanonical, sourceCanonical)) {
    return folderError('unsafe-path', 'Cannot rename a project folder into its own descendant');
  }
  if (!sameDirectory && existsNoFollow(destinationCanonical)) {
    return folderError('exists', 'Target project folder already exists');
  }

  let catalogBoundBefore = false;
  if (options.catalogPath !== undefined) {
    try {
      const catalog = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
      try {
        const disp = catalog.projectDisposition(preflight.value.projectId);
        if (disp.kind === 'pending') {
          return folderError('recovery', 'Project has a pending creation or migration operation');
        }
        if (disp.kind === 'trashed') {
          return folderError(
            'wrong-project',
            'Cannot rename a trashed project folder; restore it first',
          );
        }
        if (disp.kind === 'bound') {
          if (
            comparablePath(disp.record.root) !== comparablePath(sourceCanonical) ||
            disp.record.binding === undefined ||
            !sameProjectFolderBinding(disp.record.binding, preflight.value.binding)
          ) {
            return folderError(
              'changed',
              'Catalog binding does not match the source project folder',
            );
          }
          catalogBoundBefore = true;
        } else if (options.requireCatalogEntry === true) {
          return folderError('missing', 'Project is not registered in the folder catalog');
        }
      } finally {
        catalog.close();
      }
    } catch {
      return folderError('io', 'Could not inspect folder catalog before rename');
    }
  }

  const sqliteBackupDir = mkdtempSync(join(rootCanonical, '.joy-rename-backup-'));
  const sqliteBackupPath = join(sqliteBackupDir, 'project.sqlite');
  let moved: RelocateExecution | undefined;
  const rollbackRename = (restoreBackup = true) => {
    if (moved) {
      moved.rollback();
    }
    if (restoreBackup && (!moved || !moved.usedCrossDeviceFallback)) {
      const targetDb = join(sourceCanonical, 'project.sqlite');
      if (
        !existsNoFollow(`${targetDb}-wal`) &&
        !existsNoFollow(`${targetDb}-journal`) &&
        existsNoFollow(sqliteBackupPath)
      ) {
        restoreFileBytesInPlaceSync(sqliteBackupPath, targetDb);
      }
    }
  };
  try {
    const sourceDbPath = join(sourceCanonical, 'project.sqlite');
    if (existsNoFollow(`${sourceDbPath}-wal`) || existsNoFollow(`${sourceDbPath}-journal`)) {
      const ckDb = new DatabaseSync(sourceDbPath);
      try {
        ckDb.exec('PRAGMA busy_timeout = 5000');
        if (!checkpointWalTruncate(ckDb)) {
          return folderError(
            'busy',
            'Project database is busy; could not checkpoint WAL before rename',
          );
        }
      } catch (error) {
        const errcode = (error as { errcode?: number }).errcode;
        if (errcode === 5 || errcode === 6) {
          return folderError(
            'busy',
            'Project database is busy; could not checkpoint WAL before rename',
          );
        }
        throw error;
      } finally {
        ckDb.close();
      }
    }
    copyFileVerifiedSync(sourceDbPath, sqliteBackupPath);
    const stagedDbPath = join(sqliteBackupDir, 'staged.sqlite');
    copyFileVerifiedSync(sourceDbPath, stagedDbPath);
    const updated = updateFolderDisplayTitleInDatabaseFile(
      stagedDbPath,
      preflight.value.projectId,
      title,
    );
    if (!updated.ok) {
      return updated;
    }

    if (!sameDirectory) {
      const relocated = relocateDirectoryWithExdevFallback(
        sourceCanonical,
        destinationCanonical,
        rootCanonical,
        options.renameDirectory,
      );
      if (!relocated.ok) return relocated;
      moved = relocated.value;
    }

    restoreFileBytesInPlaceSync(stagedDbPath, join(destinationCanonical, 'project.sqlite'));

    const verifiedAfter = await openProjectFolder(
      destinationCanonical,
      preflight.value.projectId,
      'read-only',
    );
    if (!verifiedAfter.ok) {
      rollbackRename();
      return verifiedAfter;
    }
    let newBinding: ProjectFolderBinding;
    try {
      const captured = captureProjectFolderBinding(verifiedAfter.value);
      if (!captured.ok) {
        await verifiedAfter.value.close();
        rollbackRename();
        return captured;
      }
      newBinding = captured.value;
    } finally {
      await verifiedAfter.value.close();
    }

    if (
      options.catalogPath !== undefined &&
      (catalogBoundBefore || options.requireCatalogEntry === true)
    ) {
      try {
        const catalog = new SqliteProjectFolderCatalog(options.catalogPath);
        try {
          const res = catalog.relocate({
            projectId: preflight.value.projectId,
            expectedOldRoot: sourceCanonical,
            expectedOldBinding: preflight.value.binding,
            newRoot: destinationCanonical,
            newBinding,
            libraryIndexUpdate: {
              title,
              revision: updated.value.revision ?? null,
              updatedAt: new Date().toISOString(),
            },
          });
          if (res.kind !== 'relocated') {
            throw new Error(`Catalog relocate failed: ${res.kind}`);
          }
        } finally {
          catalog.close();
        }
      } catch {
        rollbackRename();
        return folderError(
          'changed',
          'Catalog update failed; project folder rename was rolled back',
        );
      }
    }

    moved?.finalizeSourceCleanup();
    return {
      ok: true,
      value: {
        projectId: preflight.value.projectId,
        previousFolder: sourceCanonical,
        folder: destinationCanonical,
        title,
        revision: updated.value.revision ?? preflight.value.revision,
        binding: newBinding,
        assetSha256s: preflight.value.assetSha256s,
        usedCrossDeviceFallback: moved?.usedCrossDeviceFallback ?? false,
      },
    };
  } catch {
    try {
      rollbackRename();
    } catch {
      /* best-effort rollback */
    }
    return folderError('io', 'Folder rename failed');
  } finally {
    try {
      rmSync(sqliteBackupDir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
}

/** Atomically move a closed project folder to an authorized destination projects root with EXDEV fallback and catalog rollback. */
export async function moveProjectFolder(
  options: MoveProjectFolderOptions,
): Promise<FolderResult<RelocatedProjectFolder>> {
  const sourceBoundary = validateProjectFolderBoundaryPath(
    options.sourceFolder,
    options.sourceProjectsRoot,
    {
      requireExists: true,
      requireNoNestedSymlinks: true,
      requireJoyprojSuffix: true,
    },
  );
  if (!sourceBoundary.ok) return sourceBoundary;
  const sourceCanonical = sourceBoundary.value.canonicalPath;

  const preflight = await verifyClosedProjectFolder(sourceCanonical, options.expectedProjectId);
  if (!preflight.ok) return preflight;
  if (
    preflight.value.lifecycleState === 'trashed' ||
    preflight.value.lifecycleState === 'unsupported'
  ) {
    return folderError('wrong-project', 'Cannot move a trashed or unsupported project folder');
  }

  const targetRootCheck = validateProjectFolderBoundaryPath(
    options.targetProjectsRoot,
    options.targetProjectsRoot,
    {
      allowRootSelf: true,
      requireExists: true,
      requireJoyprojSuffix: false,
    },
  );
  if (!targetRootCheck.ok) return targetRootCheck;
  const targetRootCanonical = targetRootCheck.value.canonicalPath;

  const folderName = options.targetFolderName ?? basename(sourceCanonical);
  const validFolderName = validateTargetFolderName(folderName);
  if (!validFolderName.ok) return validFolderName;

  const destinationCandidate = join(targetRootCanonical, validFolderName.value);
  const destBoundary = validateProjectFolderBoundaryPath(
    destinationCandidate,
    targetRootCanonical,
    {
      requireExists: false,
      requireJoyprojSuffix: true,
    },
  );
  if (!destBoundary.ok) return destBoundary;
  const destinationCanonical = destBoundary.value.canonicalPath;

  if (isSameOrDescendant(destinationCanonical, sourceCanonical)) {
    return folderError(
      'unsafe-path',
      'Cannot move a project folder into itself or its own descendant',
    );
  }
  if (existsNoFollow(destinationCanonical)) {
    return folderError('exists', 'Destination project folder already exists');
  }

  let catalogBoundBefore = false;
  if (options.catalogPath !== undefined) {
    try {
      const catalog = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
      try {
        const disp = catalog.projectDisposition(preflight.value.projectId);
        if (disp.kind === 'pending') {
          return folderError('recovery', 'Project has a pending creation or migration operation');
        }
        if (disp.kind === 'trashed') {
          return folderError(
            'wrong-project',
            'Cannot move a trashed project folder; restore it first',
          );
        }
        if (disp.kind === 'bound') {
          if (
            comparablePath(disp.record.root) !== comparablePath(sourceCanonical) ||
            disp.record.binding === undefined ||
            !sameProjectFolderBinding(disp.record.binding, preflight.value.binding)
          ) {
            return folderError(
              'changed',
              'Catalog binding does not match the source project folder',
            );
          }
          catalogBoundBefore = true;
        } else if (options.requireCatalogEntry === true) {
          return folderError('missing', 'Project is not registered in the folder catalog');
        }
      } finally {
        catalog.close();
      }
    } catch {
      return folderError('io', 'Could not inspect folder catalog before move');
    }
  }

  const relocated = relocateDirectoryWithExdevFallback(
    sourceCanonical,
    destinationCanonical,
    targetRootCanonical,
    options.renameDirectory,
  );
  if (!relocated.ok) return relocated;
  const moved = relocated.value;

  const verifiedAfter = await openProjectFolder(
    destinationCanonical,
    preflight.value.projectId,
    'read-only',
  );
  if (!verifiedAfter.ok) {
    moved.rollback();
    return verifiedAfter;
  }
  let newBinding: ProjectFolderBinding;
  try {
    const captured = captureProjectFolderBinding(verifiedAfter.value);
    if (!captured.ok) {
      await verifiedAfter.value.close();
      moved.rollback();
      return captured;
    }
    newBinding = captured.value;
  } finally {
    await verifiedAfter.value.close();
  }

  if (
    options.catalogPath !== undefined &&
    (catalogBoundBefore || options.requireCatalogEntry === true)
  ) {
    try {
      const catalog = new SqliteProjectFolderCatalog(options.catalogPath);
      try {
        const res = catalog.relocate({
          projectId: preflight.value.projectId,
          expectedOldRoot: sourceCanonical,
          expectedOldBinding: preflight.value.binding,
          newRoot: destinationCanonical,
          newBinding,
          libraryIndexUpdate: {
            updatedAt: new Date().toISOString(),
          },
        });
        if (res.kind !== 'relocated') {
          throw new Error(`Catalog relocate failed: ${res.kind}`);
        }
      } finally {
        catalog.close();
      }
    } catch {
      moved.rollback();
      return folderError('changed', 'Catalog update failed; project folder move was rolled back');
    }
  }

  moved.finalizeSourceCleanup();
  return {
    ok: true,
    value: {
      projectId: preflight.value.projectId,
      previousFolder: sourceCanonical,
      folder: destinationCanonical,
      title: preflight.value.title ?? basename(destinationCanonical, '.joyproj'),
      revision: preflight.value.revision,
      binding: newBinding,
      assetSha256s: preflight.value.assetSha256s,
      usedCrossDeviceFallback: moved.usedCrossDeviceFallback,
    },
  };
}

/** Rewrite all schema-owned project ID positions in a staged SQLite database while preserving unknown JSON fields. */
export function rewriteStagedProjectDatabaseIdentity(
  databasePath: string,
  sourceProjectId: string,
  newProjectId: string,
  newTitle: string,
): { readonly revision: string | null } {
  const db = new DatabaseSync(databasePath);
  let resultingRevision: string | null = null;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA secure_delete = ON');
    const now = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE joy_folder_metadata SET project_id = ? WHERE project_id = ?').run(
        newProjectId,
        sourceProjectId,
      );
      const hasCreation =
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'joy_folder_creation'",
          )
          .get() !== undefined;
      if (hasCreation) {
        db.exec('DELETE FROM joy_folder_creation');
        db.prepare('INSERT INTO joy_folder_creation VALUES (?, ?)').run(
          randomUUID(),
          createHash('sha256')
            .update(JSON.stringify({ sourceProjectId, newProjectId, newTitle }), 'utf8')
            .digest('hex'),
        );
      }
      const hasProfile =
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'joy_folder_profile'",
          )
          .get() !== undefined;
      if (hasProfile) {
        db.prepare(
          'UPDATE joy_folder_profile SET project_id = ?, display_name = ?, updated_at = ? WHERE project_id = ?',
        ).run(newProjectId, newTitle, now, sourceProjectId);
      }
      for (const transient of [
        'project_head_receipts',
        'project_head_retired_requests',
        'project_head_tombstones',
        'project_head_undo',
        'project_head_command_history',
        'project_lifecycle_v1',
        'joy_folder_migration',
      ]) {
        const exists =
          db
            .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
            .get(transient) !== undefined;
        if (exists) {
          db.exec(`DELETE FROM ${transient}`);
        }
      }
      const sessionTables = db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'joy_code_session%'",
        )
        .all() as Array<{ readonly name: string }>;
      for (const tbl of sessionTables) {
        if (/^[a-z0-9_]+$/iu.test(tbl.name)) {
          db.exec(`DELETE FROM "${tbl.name}"`);
        }
      }

      const hasHeads =
        db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_heads'")
          .get() !== undefined;
      if (hasHeads) {
        const row = db
          .prepare('SELECT revision, bundle_json FROM project_heads WHERE project_id = ?')
          .get(sourceProjectId) as
          { readonly revision: string; readonly bundle_json: string } | undefined;
        if (row !== undefined) {
          const parsedBundle = JSON.parse(row.bundle_json) as Record<string, unknown>;
          const rewritten = rewriteProjectBundleIdentity(parsedBundle, newProjectId, {
            newTitle,
            timestamp: now,
          });
          const idCheck = verifyCanonicalProjectIdPositions(
            rewritten as unknown as ProjectDocumentBundle,
            newProjectId,
          );
          if (!idCheck.ok) {
            throw new Error(idCheck.message);
          }
          resultingRevision = `revision-${randomUUID()}`;
          db.prepare(
            'UPDATE project_heads SET project_id = ?, revision = ?, bundle_json = ? WHERE project_id = ?',
          ).run(newProjectId, resultingRevision, JSON.stringify(rewritten), sourceProjectId);
        }
      }
      const hasDocuments =
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_documents'",
          )
          .get() !== undefined;
      if (hasDocuments) {
        const docRow = db
          .prepare(
            'SELECT revision_id, document_json, look_instances_json FROM project_documents WHERE project_id = ?',
          )
          .get(sourceProjectId) as
          | {
              readonly revision_id: string;
              readonly document_json: string;
              readonly look_instances_json: string | null;
            }
          | undefined;
        if (docRow !== undefined) {
          const parsedDoc = JSON.parse(docRow.document_json) as Record<string, unknown>;
          const parsedLook =
            docRow.look_instances_json !== null
              ? (JSON.parse(docRow.look_instances_json) as Record<string, unknown>)
              : null;
          const rewrittenRow = rewriteProjectDocumentRowIdentity(
            parsedDoc,
            parsedLook,
            newProjectId,
            {
              newTitle,
              timestamp: now,
            },
          );
          db.prepare(
            'UPDATE project_documents SET project_id = ?, revision_id = ?, document_json = ?, look_instances_json = ?, updated_at = ? WHERE project_id = ?',
          ).run(
            newProjectId,
            resultingRevision ?? `revision-${randomUUID()}`,
            JSON.stringify(rewrittenRow.document),
            rewrittenRow.lookInstances === null ? null : JSON.stringify(rewrittenRow.lookInstances),
            now,
            sourceProjectId,
          );
        }
      }
      const hasSavedVersions =
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'joy_saved_versions'",
          )
          .get() !== undefined;
      if (hasSavedVersions) {
        const versionRows = db
          .prepare(
            'SELECT version_id, snapshot_sha256, preview_relative_path, preview_sha256, bundle_json FROM joy_saved_versions WHERE project_id = ?',
          )
          .all(sourceProjectId) as Array<{
          readonly version_id: string;
          readonly snapshot_sha256: string;
          readonly preview_relative_path: string | null;
          readonly preview_sha256: string;
          readonly bundle_json: string;
        }>;
        for (const vRow of versionRows) {
          const parsedVerBundle = JSON.parse(vRow.bundle_json) as Record<string, unknown>;
          const rewrittenVerBundle = rewriteProjectBundleIdentity(parsedVerBundle, newProjectId);
          const idCheck = verifyCanonicalProjectIdPositions(
            rewrittenVerBundle as unknown as ProjectDocumentBundle,
            newProjectId,
          );
          if (!idCheck.ok) {
            throw new Error(idCheck.message);
          }
          const nextJson = JSON.stringify(rewrittenVerBundle);
          const nextSnapshotSha = createHash('sha256').update(nextJson, 'utf8').digest('hex');
          const nextPreviewSha =
            vRow.preview_relative_path === null && vRow.preview_sha256 === vRow.snapshot_sha256
              ? nextSnapshotSha
              : vRow.preview_sha256;
          db.prepare(
            'UPDATE joy_saved_versions SET project_id = ?, snapshot_sha256 = ?, preview_sha256 = ?, bundle_json = ? WHERE version_id = ?',
          ).run(newProjectId, nextSnapshotSha, nextPreviewSha, nextJson, vRow.version_id);
        }
      }
      const hasExpirations =
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'joy_saved_version_expirations'",
          )
          .get() !== undefined;
      if (hasExpirations) {
        db.prepare(
          'UPDATE joy_saved_version_expirations SET project_id = ? WHERE project_id = ?',
        ).run(newProjectId, sourceProjectId);
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
    // DELETE alone leaves earlier conversations in free pages and unused cell space.
    // Rebuild only this private staging database, before either caller publishes it.
    // A failed rebuild or incomplete checkpoint must abort the staged import.
    db.exec('VACUUM');
    if (!checkpointWalTruncate(db)) {
      throw new WalCheckpointBusyError('Staged project database checkpoint failed');
    }
    const check = db.prepare('PRAGMA quick_check').get() as
      { readonly quick_check?: string } | undefined;
    if (check?.quick_check !== 'ok') {
      throw new Error('Staged project database failed integrity check');
    }
  } finally {
    db.close();
  }
  return { revision: resultingRevision };
}

function copyProjectPayloadEntries(srcDir: string, dstDir: string, skipRootFiles = true): void {
  const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (skipRootFiles && (entry.name === 'cache' || entry.name.startsWith('project.sqlite'))) {
      continue;
    }
    if (!validateProjectFolderSegment(entry.name) || entry.isSymbolicLink()) {
      throw new Error(`Unsafe entry in project folder: ${entry.name}`);
    }
    const srcChild = join(srcDir, entry.name);
    const dstChild = join(dstDir, entry.name);
    const stat = lstatSync(srcChild);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink in project folder: ${entry.name}`);
    }
    if (stat.isDirectory()) {
      mkdirSync(dstChild);
      if (entry.name === 'assets' && skipRootFiles) {
        const assetEntries = readdirSync(srcChild, { withFileTypes: true }).sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
        for (const assetEntry of assetEntries) {
          if (
            assetEntry.name.startsWith('.anchor.sqlite') ||
            assetEntry.name.startsWith('.import-')
          ) {
            continue;
          }
          if (!validateProjectFolderSegment(assetEntry.name) || assetEntry.isSymbolicLink()) {
            throw new Error(`Unsafe asset entry: ${assetEntry.name}`);
          }
          const srcAsset = join(srcChild, assetEntry.name);
          const dstAsset = join(dstChild, assetEntry.name);
          const assetStat = lstatSync(srcAsset);
          if (assetStat.isSymbolicLink() || !assetStat.isFile()) {
            throw new Error(`Unsafe asset entry type: ${assetEntry.name}`);
          }
          copyFileVerifiedSync(srcAsset, dstAsset);
        }
      } else {
        copyProjectPayloadEntries(srcChild, dstChild, false);
      }
    } else if (stat.isFile()) {
      copyFileVerifiedSync(srcChild, dstChild);
    }
  }
}

/** Duplicate a closed project folder into a fresh distinct UUID while preserving owned media hashes, unknown JSON fields, and leaving the source byte-identical. */
export async function duplicateProjectFolder(
  options: DuplicateProjectFolderOptions,
): Promise<FolderResult<DuplicatedProjectFolder>> {
  const validTitle = validateTitle(options.newTitle);
  if (!validTitle.ok) return validTitle;
  const title = validTitle.value;
  const newProjectId = options.newProjectId ?? randomUUID();
  if (!VALID_PROJECT_ID.test(newProjectId) || hasControlOrBidiOverride(newProjectId)) {
    return folderError('invalid-input', 'Invalid duplicate project UUID');
  }

  const sourceBoundary = validateProjectFolderBoundaryPath(
    options.sourceFolder,
    options.sourceProjectsRoot,
    {
      requireExists: true,
      requireNoNestedSymlinks: true,
      requireJoyprojSuffix: true,
    },
  );
  if (!sourceBoundary.ok) return sourceBoundary;
  const sourceCanonical = sourceBoundary.value.canonicalPath;

  const targetRootRaw = options.targetProjectsRoot ?? options.sourceProjectsRoot;
  const targetRootCheck = validateProjectFolderBoundaryPath(targetRootRaw, targetRootRaw, {
    allowRootSelf: true,
    requireExists: true,
    requireJoyprojSuffix: false,
  });
  if (!targetRootCheck.ok) return targetRootCheck;
  const targetRootCanonical = targetRootCheck.value.canonicalPath;

  const preflight = await verifyClosedProjectFolder(
    sourceCanonical,
    options.expectedSourceProjectId,
  );
  if (!preflight.ok) return preflight;
  if (
    preflight.value.lifecycleState === 'trashed' ||
    preflight.value.lifecycleState === 'unsupported'
  ) {
    return folderError('wrong-project', 'Only active closed projects can be duplicated');
  }
  if (newProjectId === preflight.value.projectId) {
    return folderError(
      'invalid-input',
      'Duplicate project UUID must differ from the source project UUID',
    );
  }

  const destName = projectFolderName(title, newProjectId);
  const destBoundary = validateProjectFolderBoundaryPath(
    join(targetRootCanonical, destName),
    targetRootCanonical,
    {
      requireExists: false,
      requireJoyprojSuffix: true,
    },
  );
  if (!destBoundary.ok) return destBoundary;
  const destinationCanonical = destBoundary.value.canonicalPath;
  if (isSameOrDescendant(destinationCanonical, sourceCanonical)) {
    return folderError(
      'unsafe-path',
      'Duplicate destination cannot be inside the source project folder',
    );
  }
  if (existsNoFollow(destinationCanonical)) {
    return folderError('exists', 'Duplicate destination folder already exists');
  }

  const stageDir = mkdtempSync(join(targetRootCanonical, '.joy-dup-stage-'));
  let published = false;
  try {
    mkdirSync(join(stageDir, 'cache'));
    copyProjectPayloadEntries(sourceCanonical, stageDir, true);
    if (!existsSync(join(stageDir, 'assets'))) {
      mkdirSync(join(stageDir, 'assets'));
    }
    const anchorPath = join(stageDir, 'assets', '.anchor.sqlite');
    const anchor = new DatabaseSync(anchorPath);
    try {
      anchor.exec(
        'PRAGMA journal_mode=WAL; CREATE TABLE joy_anchor (version INTEGER NOT NULL); INSERT INTO joy_anchor VALUES (1)',
      );
      if (!checkpointWalTruncate(anchor)) {
        return folderError('busy', 'Anchor database WAL checkpoint is busy');
      }
    } finally {
      anchor.close();
    }

    const stagedDbPath = join(stageDir, 'project.sqlite');
    copyFileVerifiedSync(join(sourceCanonical, 'project.sqlite'), stagedDbPath);
    const rewritten = rewriteStagedProjectDatabaseIdentity(
      stagedDbPath,
      preflight.value.projectId,
      newProjectId,
      title,
    );

    if (existsNoFollow(destinationCanonical)) {
      return folderError('exists', 'Duplicate destination folder already exists');
    }
    renameSync(stageDir, destinationCanonical);
    published = true;

    const verified = await openProjectFolder(destinationCanonical, newProjectId, 'read-only');
    if (!verified.ok) {
      rmSync(destinationCanonical, { recursive: true, force: true });
      return verified;
    }
    let binding: ProjectFolderBinding;
    try {
      const captured = captureProjectFolderBinding(verified.value);
      if (!captured.ok) {
        await verified.value.close();
        rmSync(destinationCanonical, { recursive: true, force: true });
        return captured;
      }
      binding = captured.value;
    } finally {
      await verified.value.close();
    }

    if (options.catalogPath !== undefined) {
      try {
        const catalog = new SqliteProjectFolderCatalog(options.catalogPath);
        try {
          const registration = catalog.register({
            projectId: newProjectId,
            root: destinationCanonical,
            binding,
          });
          if (registration.kind !== 'registered') {
            throw new Error(`Catalog registration conflict: ${registration.kind}`);
          }
        } finally {
          catalog.close();
        }
      } catch {
        rmSync(destinationCanonical, { recursive: true, force: true });
        return folderError(
          'changed',
          'Failed to register duplicate project in catalog; destination rolled back',
        );
      }
    }

    return {
      ok: true,
      value: {
        sourceProjectId: preflight.value.projectId,
        sourceFolder: sourceCanonical,
        projectId: newProjectId,
        folder: destinationCanonical,
        title,
        revision: rewritten.revision,
        binding,
        assetSha256s: preflight.value.assetSha256s,
      },
    };
  } catch (error) {
    if (published && existsNoFollow(destinationCanonical)) {
      try {
        rmSync(destinationCanonical, { recursive: true, force: true });
      } catch {
        /* best-effort rollback */
      }
    }
    if (error instanceof WalCheckpointBusyError) {
      return folderError('busy', error.message);
    }
    return folderError('io', 'Project duplication failed');
  } finally {
    if (!published && existsNoFollow(stageDir)) {
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}

export { normalize, parse };
