import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';

function isInside(baseDir: string, candidate: string): boolean {
  const relativePath = path.relative(baseDir, candidate);
  const leavesBase = relativePath === '..' || relativePath.startsWith(`..${path.sep}`);
  return !leavesBase && !path.isAbsolute(relativePath);
}

type PathInspection =
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'valid'; readonly realPath: string };

function isMissingPathError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function inspectRootDirectory(rootPath: string): PathInspection {
  try {
    lstatSync(rootPath);
  } catch (error) {
    return isMissingPathError(error) ? { kind: 'missing' } : { kind: 'invalid' };
  }
  try {
    const realPath = realpathSync(rootPath);
    return statSync(realPath).isDirectory() ? { kind: 'valid', realPath } : { kind: 'invalid' };
  } catch {
    return { kind: 'invalid' };
  }
}

function inspectContainedEntry(
  realRoot: string,
  entryPath: string,
  expectedKind: 'directory' | 'file',
): PathInspection {
  try {
    lstatSync(entryPath);
  } catch (error) {
    return isMissingPathError(error) ? { kind: 'missing' } : { kind: 'invalid' };
  }
  try {
    const realPath = realpathSync(entryPath);
    const stat = statSync(realPath);
    if (!isInside(realRoot, realPath)) return { kind: 'invalid' };
    if (expectedKind === 'directory' ? !stat.isDirectory() : !stat.isFile())
      return { kind: 'invalid' };
    return { kind: 'valid', realPath };
  } catch {
    // lstat succeeded, so a failed realpath is a dangling or otherwise invalid
    // link. Do not treat it like an absent managed asset and fall back.
    return { kind: 'invalid' };
  }
}

/** Resolves a library-relative file while keeping lexical and symlink paths inside the library. */
export function resolveLibraryAssetPath(baseDir: string, relativePath: string): string | undefined {
  if (
    relativePath.length === 0 ||
    path.isAbsolute(relativePath) ||
    /^[A-Za-z]:/.test(relativePath) ||
    relativePath.startsWith('/') ||
    relativePath.startsWith('\\')
  ) {
    return undefined;
  }

  const normalizedBase = path.resolve(baseDir);
  const managedImage = /^(?:images|image)\/(joylib-[a-f0-9]{64})$/u.exec(
    relativePath.replaceAll('\\', '/'),
  );
  if (managedImage !== null) {
    const assetId = managedImage[1]!;
    const canonical = path.join(normalizedBase, 'images', assetId);
    const legacy = path.join(normalizedBase, 'image', assetId);
    // Desktop's canonical layout wins whenever it exists, independent of the
    // spelling saved by the importing host. Preserve the alternate singular
    // layout as a bounded fallback for older CLI-authored projects.
    const root = inspectRootDirectory(normalizedBase);
    // Preserve the ordinary missing-file result when the configured library
    // itself has not been created yet.
    if (root.kind === 'missing') return canonical;
    if (root.kind !== 'valid') return undefined;

    const canonicalDirectory = path.join(normalizedBase, 'images');
    const canonicalParent = inspectContainedEntry(root.realPath, canonicalDirectory, 'directory');
    if (canonicalParent.kind === 'invalid') return undefined;
    if (canonicalParent.kind === 'valid') {
      const canonicalFile = inspectContainedEntry(root.realPath, canonical, 'file');
      if (canonicalFile.kind === 'invalid') return undefined;
      if (canonicalFile.kind === 'valid') return canonical;
    }

    const legacyDirectory = path.join(normalizedBase, 'image');
    const legacyParent = inspectContainedEntry(root.realPath, legacyDirectory, 'directory');
    if (legacyParent.kind === 'invalid') return undefined;
    if (legacyParent.kind === 'valid') {
      const legacyFile = inspectContainedEntry(root.realPath, legacy, 'file');
      if (legacyFile.kind === 'invalid') return undefined;
      if (legacyFile.kind === 'valid') return legacy;
    }

    return canonical;
  }

  return resolveContainedPath(normalizedBase, path.resolve(normalizedBase, relativePath));
}

function resolveContainedPath(normalizedBase: string, candidate: string): string | undefined {
  if (!isInside(normalizedBase, candidate)) return undefined;
  if (existsSync(candidate)) {
    try {
      const realBase = realpathSync(normalizedBase);
      const realCandidate = realpathSync(candidate);
      if (!isInside(realBase, realCandidate)) return undefined;
    } catch {
      return undefined;
    }
  }
  return candidate;
}

/** Reads up to `length` bytes from the start of a file; an unreadable file gives an empty array. */
export function readFileHead(filePath: string, length: number): Uint8Array {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(filePath, 'r');
    const buffer = new Uint8Array(length);
    const read = readSync(descriptor, buffer, 0, length, 0);
    return buffer.subarray(0, read);
  } catch {
    return new Uint8Array(0);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}
