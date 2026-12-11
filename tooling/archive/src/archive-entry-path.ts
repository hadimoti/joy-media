import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/u;

function hasForbiddenControlOrBidiChar(segment: string): boolean {
  for (const char of segment) {
    const code = char.codePointAt(0);
    if (
      code === undefined ||
      code < 0x20 ||
      code === 0x7f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

/** Portable archive paths must be relative and unambiguous on Windows and Linux. */
export function isPortableArchivePathSegment(segment: string): boolean {
  if (
    segment.length === 0 ||
    segment === '.' ||
    segment === '..' ||
    /[<>:"|?*\\/]/u.test(segment) ||
    hasForbiddenControlOrBidiChar(segment) ||
    /[. ]$/u.test(segment)
  ) {
    return false;
  }
  const stem = segment.split('.')[0]!.toLowerCase();
  return !RESERVED_WINDOWS_NAMES.test(stem);
}

export function isPortableArchiveEntryName(name: string): boolean {
  return name.length > 0 && name.split('/').every(isPortableArchivePathSegment);
}

/**
 * Normalizes a relative Windows (`\`) or POSIX (`/`) archive path to canonical POSIX `/`.
 * Rejects leading `/` or `\`, drive-letter prefixes, UNC prefixes, traversal (`..` / `.`),
 * empty segments, NUL/control/bidi characters, trailing dots/spaces, and Windows reserved names.
 */
export function normalizePortableArchivePath(rawPath: string): string {
  if (
    rawPath.length === 0 ||
    rawPath.startsWith('/') ||
    rawPath.startsWith('\\') ||
    /^[A-Za-z]:/u.test(rawPath)
  ) {
    throw new Error(`Invalid archive entry path: ${JSON.stringify(rawPath)}`);
  }
  const posixPath = rawPath.replace(/\\/gu, '/');
  if (!isPortableArchiveEntryName(posixPath)) {
    throw new Error(`Non-portable archive entry path: ${JSON.stringify(rawPath)}`);
  }
  return posixPath;
}

function isWithinCanonicalRoot(canonicalRoot: string, candidatePath: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function lstatIfExists(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

/**
 * Resolves a validated archive entry target strictly inside `stagingRoot`, refusing any
 * symlink, Windows junction, reparse point, or path-escape alias along `stagingRoot`
 * or any existing ancestor/target inside it.
 */
export function resolveArchiveExtractionPath(stagingRoot: string, entryName: string): string {
  if (!isPortableArchiveEntryName(entryName)) {
    throw new Error(`Unsafe archive entry name: ${JSON.stringify(entryName)}`);
  }
  const rootStat = lstatSync(stagingRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Archive staging root must be a non-symlink directory: ${stagingRoot}`);
  }
  const canonicalStagingRoot = realpathSync.native(stagingRoot);
  const segments = entryName.split('/');

  let currentCanonical = canonicalStagingRoot;
  let currentRaw = canonicalStagingRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    currentRaw = path.join(currentRaw, segment);
    const stat = lstatIfExists(currentRaw);
    if (stat === null) {
      return path.join(currentCanonical, ...segments.slice(index));
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Symlink or junction detected along archive extraction path: ${entryName}`);
    }
    const isLeaf = index === segments.length - 1;
    if (isLeaf) {
      if (stat.isDirectory()) {
        throw new Error(
          `Archive extraction path collides with an existing directory: ${entryName}`,
        );
      }
      const parentCanonical = realpathSync.native(path.dirname(currentRaw));
      if (!isWithinCanonicalRoot(canonicalStagingRoot, parentCanonical)) {
        throw new Error(`Archive extraction parent escaped staging root: ${entryName}`);
      }
      return path.join(parentCanonical, segment);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Archive extraction ancestor is not a directory: ${entryName}`);
    }
    const nextCanonical = realpathSync.native(currentRaw);
    if (!isWithinCanonicalRoot(canonicalStagingRoot, nextCanonical)) {
      throw new Error(`Archive extraction directory escaped staging root: ${entryName}`);
    }
    currentCanonical = nextCanonical;
  }

  throw new Error(`Invalid archive entry name: ${entryName}`);
}

export class ArchiveEntryNames {
  private readonly files = new Set<string>();
  private readonly directories = new Set<string>();

  add(name: string): boolean {
    const normalized = name.toLowerCase();
    const parts = normalized.split('/');
    const parents = parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
    if (
      this.files.has(normalized) ||
      this.directories.has(normalized) ||
      parents.some((parent) => this.files.has(parent))
    ) {
      return false;
    }
    this.files.add(normalized);
    parents.forEach((parent) => this.directories.add(parent));
    return true;
  }
}
