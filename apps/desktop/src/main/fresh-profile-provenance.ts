import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  fsyncSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const PENDING = '.joy-agent-policy-origin-v1.pending';
const SPENT = '.joy-agent-policy-origin-v1.spent';
function marker(directory: string, root: { dev: number; ino: number }): string {
  const normalized = process.platform === 'win32' ? directory.toLowerCase() : directory;
  return JSON.stringify({
    version: 1,
    pathDigest: createHash('sha256').update(normalized).digest('hex'),
    device: root.dev,
    inode: root.ino,
  });
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Call only at the host's explicit profile-creation boundary, before any DB or
 * browser storage opens. Existing/ambiguous directories are never claimed.
 * A crash after mkdir but before the marker is durable fails closed.
 */
export function createFreshDesktopProfile(directory: string): boolean {
  if (!isAbsolute(directory) || !samePath(resolve(directory), directory)) return false;
  try {
    const parent = dirname(directory);
    if (!samePath(realpathSync.native(parent), parent)) return false;
    mkdirSync(directory, { mode: 0o700 });
    const root = lstatSync(directory);
    if (
      !root.isDirectory() ||
      root.isSymbolicLink() ||
      !samePath(realpathSync.native(directory), directory)
    )
      return false;
    const fd = openSync(join(directory, PENDING), 'wx', 0o600);
    try {
      writeFileSync(fd, marker(directory, root), 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    // Do not remove a directory that another process may already have used.
    return false;
  }
}

/**
 * Atomically spend a positive birth marker before exposing any authority.
 * Existing or unreadable policy also spends it, so clearing settings later
 * cannot resurrect a fresh-profile grant. A lost marker fails closed.
 */
export function consumeFreshDesktopProfile(
  directory: string,
  policyState: 'absent' | 'existing' | 'unknown',
): boolean {
  if (!isAbsolute(directory) || !samePath(resolve(directory), directory)) return false;
  let fd: number | undefined;
  try {
    const root = lstatSync(directory);
    if (
      !root.isDirectory() ||
      root.isSymbolicLink() ||
      !samePath(realpathSync.native(directory), directory)
    )
      return false;
    const pending = join(directory, PENDING),
      spent = join(directory, SPENT);
    const before = lstatSync(pending);
    const expected = marker(directory, root);
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink !== 1 ||
      before.size !== Buffer.byteLength(expected)
    )
      return false;
    fd = openSync(pending, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size !== before.size ||
      readFileSync(fd, 'utf8') !== expected
    )
      return false;
    const after = fstatSync(fd);
    if (
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs ||
      after.ctimeMs !== opened.ctimeMs
    )
      return false;
    // Hard-link creation is atomic and refuses a prior spent marker.
    linkSync(pending, spent);
    const spentInfo = lstatSync(spent),
      pendingInfo = lstatSync(pending),
      rootAfter = lstatSync(directory);
    const final = fstatSync(fd),
      verify = Buffer.alloc(Buffer.byteLength(expected) + 1);
    const verifyBytes = readSync(fd, verify, 0, verify.length, 0);
    if (
      spentInfo.dev !== opened.dev ||
      spentInfo.ino !== opened.ino ||
      pendingInfo.dev !== opened.dev ||
      pendingInfo.ino !== opened.ino ||
      rootAfter.dev !== root.dev ||
      rootAfter.ino !== root.ino ||
      !rootAfter.isDirectory() ||
      rootAfter.isSymbolicLink() ||
      final.size !== opened.size ||
      final.mtimeMs !== opened.mtimeMs ||
      verifyBytes !== Buffer.byteLength(expected) ||
      verify.subarray(0, verifyBytes).toString('utf8') !== expected
    )
      return false;
    try {
      unlinkSync(pending);
    } catch {
      /* The durable spent link still prevents reuse. */
    }
    return policyState === 'absent';
  } catch {
    return false;
  } finally {
    if (fd !== undefined)
      try {
        closeSync(fd);
      } catch {
        /* No authority on read failure. */
      }
  }
}
