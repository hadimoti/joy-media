import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const WINDOWS_INSTALL_REQUIRED_FILES = [
  'joy-media.exe',
  'host-capabilities.json',
  'uninstall.cmd',
  'icudtl.dat',
  'resources.pak',
  'v8_context_snapshot.bin',
  'snapshot_blob.bin',
  'chrome_100_percent.pak',
  'chrome_200_percent.pak',
  'ffmpeg.dll',
  'bin/joy-cli-node.exe',
  'bin/joy.cmd',
  'bin/joy-media.cmd',
  'bin/NODE-LICENSE.txt',
  'resources/app/package.json',
  'resources/app/dist/main/electron-entry.js',
  'resources/app/dist/preload/preload.cjs',
  'resources/app/renderer/index.html',
  'resources/app/renderer/headless-render.html',
  'resources/app/cli/joy-media-bundle.mjs',
  'resources/app/worker/joy-worker.exe',
  'resources/app/worker/index.js',
  'resources/app/node_modules/playwright-core/package.json',
];

const WINDOWS_HOST_CAPABILITIES_MANIFEST = 'host-capabilities.json';
const WINDOWS_INSTALLER_ROOT_SCRIPTS = new Set(['setup-joymedia.ps1', 'install.cmd']);
const WINDOWS_SETUP_ONLY_ROOT_SCRIPTS = new Set([
  ...WINDOWS_INSTALLER_ROOT_SCRIPTS,
  WINDOWS_HOST_CAPABILITIES_MANIFEST,
]);

const WINDOWS_UPGRADE_LOCK = '.joy-upgrade.lock';
const WINDOWS_UPGRADE_JOURNAL = '.joy-upgrade-journal.json';
const WINDOWS_UNINSTALL_JOURNAL = '.joy-uninstall-journal.json';
const WINDOWS_UNINSTALL_JOURNAL_TEMP_PREFIX = '.joy-uninstall-journal.json.tmp-';

function isReservedUpgradeControlName(entryName) {
  if (typeof entryName !== 'string' || entryName.length === 0) return false;
  const lower = entryName.toLowerCase();
  return (
    lower === '.joy-stage-fingerprints.json' ||
    lower === '.joy-moved' ||
    lower.startsWith('.joy-upgrade') ||
    lower.startsWith('.joy-uninstall')
  );
}

function isSafeRelativeSegment(seg) {
  return (
    typeof seg === 'string' &&
    seg.trim() !== '' &&
    seg !== '.' &&
    seg !== '..' &&
    !seg.includes('\\') &&
    !seg.includes('/') &&
    !seg.includes(':') &&
    ![...seg].some((ch) => ch.charCodeAt(0) < 0x20)
  );
}

function normalizePackageMainRelativePath(rawMain) {
  if (typeof rawMain !== 'string' || rawMain.trim().length === 0) {
    return null;
  }
  if (
    rawMain.includes(':') ||
    rawMain.includes('\\') ||
    rawMain.startsWith('/') ||
    rawMain.endsWith('/') ||
    [...rawMain].some((ch) => ch.charCodeAt(0) < 0x20)
  ) {
    return null;
  }
  const trimmed = rawMain.startsWith('./') ? rawMain.slice(2) : rawMain;
  if (trimmed.length === 0 || trimmed.startsWith('/')) {
    return null;
  }
  const segments = trimmed.split('/');
  if (segments.length === 0 || segments.some((seg) => !isSafeRelativeSegment(seg))) {
    return null;
  }
  return segments.join('/');
}

function isRegularNonSymlinkRelativeFile(rootDir, relativePath, requireNonEmpty = true) {
  if (!existsSync(rootDir)) return false;
  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
  const segments = relativePath.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => !isSafeRelativeSegment(seg))) {
    return false;
  }
  let cursor = rootDir;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = join(cursor, segments[i]);
    if (!existsSync(cursor)) return false;
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) return false;
    if (i < segments.length - 1) {
      if (!st.isDirectory()) return false;
    } else {
      if (!st.isFile()) return false;
      if (requireNonEmpty && st.size <= 0) return false;
    }
  }
  return true;
}

const WINDOWS_INSTALL_RECEIPT = 'install-receipt.json';
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;

export class IsolatedInstallError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'IsolatedInstallError';
    this.code = code;
    this.rolledBack = details.rolledBack ?? false;
    this.details = details;
  }
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function normalizeForCompare(pathValue) {
  const resolved = resolve(pathValue);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithin(parentPath, candidatePath) {
  const rel = relative(parentPath, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function isSameOrWithin(parentPath, candidatePath) {
  const rel = relative(parentPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertNoSymlinksOnWalk(fromAncestor, targetPath) {
  const rel = relative(fromAncestor, targetPath);
  const parts = rel === '' ? [] : rel.split(sep).filter(Boolean);
  let cursor = fromAncestor;
  if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
    throw new IsolatedInstallError('SYMLINK_FORBIDDEN', `Symlink forbidden at boundary: ${cursor}`);
  }
  for (const part of parts) {
    cursor = join(cursor, part);
    if (!existsSync(cursor)) break;
    if (lstatSync(cursor).isSymbolicLink()) {
      throw new IsolatedInstallError('SYMLINK_FORBIDDEN', `Symlink forbidden in path: ${cursor}`);
    }
  }
}

function deepestExistingAncestor(targetPath, boundaryRoot) {
  let cursor = resolve(targetPath);
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    if (!isSameOrWithin(boundaryRoot, parent)) {
      return boundaryRoot;
    }
    cursor = parent;
  }
  return cursor;
}

function assertNotSystemOrRealUserPath(resolvedTarget) {
  const normTarget = normalizeForCompare(resolvedTarget);
  const parsedRoot = resolve(resolvedTarget, sep);
  if (normTarget === normalizeForCompare(parsedRoot)) {
    throw new IsolatedInstallError(
      'OUT_OF_ROOT',
      `Refusing drive/filesystem root: ${resolvedTarget}`,
    );
  }
  if (/^[a-z]:\\?$/i.test(resolvedTarget.trim())) {
    throw new IsolatedInstallError('OUT_OF_ROOT', `Refusing drive root: ${resolvedTarget}`);
  }
  const env = process.env;
  const forbiddenExact = [
    env.SystemRoot,
    env.WINDIR,
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.APPDATA ? join(env.APPDATA, '@joy-media') : undefined,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs') : undefined,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'JOY Media') : undefined,
    env.USERPROFILE ? join(env.USERPROFILE, 'Documents', 'JOY Projects') : undefined,
  ].filter(Boolean);

  for (const forbidden of forbiddenExact) {
    const normForbidden = normalizeForCompare(forbidden);
    if (
      normTarget === normForbidden ||
      isSameOrWithin(normForbidden, normTarget) ||
      isSameOrWithin(normTarget, normForbidden)
    ) {
      // Only block when the resolved target actually overlaps a real system/user path.
      // Isolated test boundaries under temp/scratch won't match unless a caller passes real AppData.
      throw new IsolatedInstallError(
        'OUT_OF_ROOT',
        `Refusing non-isolated host/user target overlapping ${forbidden}: ${resolvedTarget}`,
      );
    }
  }
}

/**
 * Verifies that `targetPath` is strictly confined under `boundaryRoot`, traverses no symlinks,
 * and does not point at any system or real user profile path.
 */
export function assertIsolatedSandboxTarget(targetPath, boundaryRoot, options = {}) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    throw new IsolatedInstallError('OUT_OF_ROOT', 'Target path must be a non-empty string.');
  }
  if (typeof boundaryRoot !== 'string' || boundaryRoot.trim() === '') {
    throw new IsolatedInstallError('OUT_OF_ROOT', 'Boundary root must be a non-empty string.');
  }
  const resolvedBoundary = resolve(boundaryRoot);
  if (!existsSync(resolvedBoundary)) {
    throw new IsolatedInstallError(
      'OUT_OF_ROOT',
      `Isolation boundary root does not exist: ${resolvedBoundary}`,
    );
  }
  const boundaryStat = lstatSync(resolvedBoundary);
  if (boundaryStat.isSymbolicLink() || !boundaryStat.isDirectory()) {
    throw new IsolatedInstallError(
      'SYMLINK_FORBIDDEN',
      `Isolation boundary root must be a regular non-symlink directory: ${resolvedBoundary}`,
    );
  }
  const realBoundary = realpathSync.native(resolvedBoundary);
  if (normalizeForCompare(realBoundary) !== normalizeForCompare(resolvedBoundary)) {
    throw new IsolatedInstallError(
      'SYMLINK_FORBIDDEN',
      `Isolation boundary root traverses a symlink: ${resolvedBoundary}`,
    );
  }

  const resolvedTarget = resolve(targetPath);
  if (!isWithin(resolvedBoundary, resolvedTarget)) {
    throw new IsolatedInstallError(
      'OUT_OF_ROOT',
      `Target "${resolvedTarget}" escapes isolation boundary "${resolvedBoundary}".`,
    );
  }
  assertNotSystemOrRealUserPath(resolvedTarget);
  assertNoSymlinksOnWalk(resolvedBoundary, resolvedTarget);

  const existingAncestor = deepestExistingAncestor(resolvedTarget, resolvedBoundary);
  const realAncestor = realpathSync.native(existingAncestor);
  if (!isSameOrWithin(realBoundary, realAncestor)) {
    throw new IsolatedInstallError(
      'SYMLINK_FORBIDDEN',
      `Target "${resolvedTarget}" resolves outside isolation boundary "${realBoundary}".`,
    );
  }
  if (options.mustExist) {
    if (!existsSync(resolvedTarget)) {
      throw new IsolatedInstallError('NOT_INSTALLED', `Target does not exist: ${resolvedTarget}`);
    }
    const stat = lstatSync(resolvedTarget);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new IsolatedInstallError(
        'SYMLINK_FORBIDDEN',
        `Target must be a non-symlink directory: ${resolvedTarget}`,
      );
    }
  }
  return resolvedTarget;
}

export function assertDisjointSandboxRoots(boundaryRoot, installRoot, profileRoot, projectsRoot) {
  const install = assertIsolatedSandboxTarget(installRoot, boundaryRoot);
  const profile = assertIsolatedSandboxTarget(profileRoot, boundaryRoot);
  const projects = assertIsolatedSandboxTarget(projectsRoot, boundaryRoot);

  const pairs = [
    ['installRoot', install, 'profileRoot', profile],
    ['installRoot', install, 'projectsRoot', projects],
    ['profileRoot', profile, 'projectsRoot', projects],
  ];
  for (const [nameA, pathA, nameB, pathB] of pairs) {
    if (isSameOrWithin(pathA, pathB) || isSameOrWithin(pathB, pathA)) {
      throw new IsolatedInstallError(
        'OUT_OF_ROOT',
        `${nameA} (${pathA}) and ${nameB} (${pathB}) must be disjoint inside the isolation sandbox.`,
      );
    }
  }
  return { installRoot: install, profileRoot: profile, projectsRoot: projects };
}

/**
 * Walks a directory without following symlinks and returns sorted `{ path, bytes, sha256 }` entries.
 */
export function snapshotDirectoryDigests(dirPath, options = {}) {
  const ignoreRootLower = new Set(
    Array.isArray(options?.ignoreRootEntryNames)
      ? options.ignoreRootEntryNames.map((n) => String(n).toLowerCase())
      : [],
  );
  const resolved = resolve(dirPath);
  if (!existsSync(resolved)) {
    return { exists: false, files: [] };
  }
  const rootStat = lstatSync(resolved);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new IsolatedInstallError(
      'SYMLINK_FORBIDDEN',
      `Snapshot root must be a regular directory: ${resolved}`,
    );
  }
  const files = [];
  function walk(currentDir, prefix = '') {
    for (const entryName of readdirSync(currentDir).sort()) {
      if (!prefix && ignoreRootLower.has(entryName.toLowerCase())) {
        continue;
      }
      const rel = prefix ? `${prefix}/${entryName}` : entryName;
      const full = join(currentDir, entryName);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) {
        throw new IsolatedInstallError(
          'SYMLINK_FORBIDDEN',
          `Symlink forbidden in directory: ${full}`,
        );
      }
      if (info.isDirectory()) {
        walk(full, rel);
      } else if (info.isFile()) {
        files.push({
          path: rel,
          bytes: info.size,
          sha256: sha256File(full),
        });
      } else {
        throw new IsolatedInstallError('INVALID_PAYLOAD', `Unsupported entry type at ${full}`);
      }
    }
  }
  walk(resolved);
  return { exists: true, files };
}

function assertSnapshotsEqual(expected, actual, label) {
  if (expected.exists !== actual.exists || expected.files.length !== actual.files.length) {
    throw new IsolatedInstallError(
      'UPGRADE_FAILED',
      `${label} file inventory changed unexpectedly (expected ${expected.files.length} files, found ${actual.files.length}).`,
    );
  }
  for (let i = 0; i < expected.files.length; i += 1) {
    const a = expected.files[i];
    const b = actual.files[i];
    if (a.path !== b.path || a.bytes !== b.bytes || a.sha256 !== b.sha256) {
      throw new IsolatedInstallError(
        'UPGRADE_FAILED',
        `${label} file digest changed for ${a.path}: ${a.sha256} -> ${b.sha256}`,
      );
    }
  }
}

/**
 * Validates that a Windows x64 installer payload directory contains all required binaries and metadata,
 * traverses no symlinks, and reports its version and SHA-256 file inventory.
 */
export function validateWindowsInstallPayload(payloadRoot) {
  const resolved = resolve(payloadRoot);
  if (!existsSync(resolved)) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Payload directory does not exist: ${resolved}`,
    );
  }
  const rootStat = lstatSync(resolved);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new IsolatedInstallError(
      'SYMLINK_FORBIDDEN',
      `Payload root must be a non-symlink directory: ${resolved}`,
    );
  }
  if (normalizeForCompare(realpathSync.native(resolved)) !== normalizeForCompare(resolved)) {
    throw new IsolatedInstallError(
      'SYMLINK_FORBIDDEN',
      `Payload root traverses a symlink: ${resolved}`,
    );
  }

  const snapshot = snapshotDirectoryDigests(resolved);
  const byPath = new Map(snapshot.files.map((entry) => [entry.path, entry]));
  const missing = WINDOWS_INSTALL_REQUIRED_FILES.filter((rel) => {
    const entry = byPath.get(rel);
    return !entry || entry.bytes <= 0;
  });
  if (missing.length > 0) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Windows install payload is incomplete (missing required files: ${missing.join(', ')})`,
    );
  }

  const manifestEntry = byPath.get(WINDOWS_HOST_CAPABILITIES_MANIFEST);
  if (!manifestEntry || manifestEntry.bytes <= 0) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      'Windows install payload is incomplete (host-capabilities.json is missing or empty).',
    );
  }
  let hostManifest;
  try {
    hostManifest = JSON.parse(
      readFileSync(join(resolved, WINDOWS_HOST_CAPABILITIES_MANIFEST), 'utf8'),
    );
  } catch (err) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Windows install payload is incomplete (malformed host-capabilities.json: ${
        err instanceof Error ? err.message : String(err)
      })`,
    );
  }
  if (
    !hostManifest ||
    typeof hostManifest !== 'object' ||
    !Array.isArray(hostManifest.files) ||
    hostManifest.files.length === 0
  ) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      'Windows install payload is incomplete (host-capabilities.json has no valid files list).',
    );
  }
  const byLowerPath = new Map(snapshot.files.map((entry) => [entry.path.toLowerCase(), entry]));
  const manifestByLowerPath = new Map();
  const allowedDirectoryPrefixes = new Set();
  for (const fileSpec of hostManifest.files) {
    const relPath = fileSpec?.path;
    const expectedBytes = fileSpec?.bytes;
    const expectedSha256 = fileSpec?.sha256;
    if (
      typeof relPath !== 'string' ||
      relPath.length === 0 ||
      relPath.toLowerCase() === WINDOWS_HOST_CAPABILITIES_MANIFEST ||
      relPath.startsWith('/') ||
      relPath.endsWith('/') ||
      relPath.includes('\\') ||
      relPath.includes(':') ||
      !Number.isInteger(expectedBytes) ||
      expectedBytes < 0 ||
      typeof expectedSha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(expectedSha256)
    ) {
      throw new IsolatedInstallError(
        'INVALID_PAYLOAD',
        `Windows install payload is incomplete (invalid file entry in host-capabilities.json: ${JSON.stringify(
          relPath,
        )})`,
      );
    }
    const lowerRelPath = relPath.toLowerCase();
    if (manifestByLowerPath.has(lowerRelPath)) {
      throw new IsolatedInstallError(
        'INVALID_PAYLOAD',
        `Windows install payload is incomplete (duplicate file entry in host-capabilities.json: ${relPath})`,
      );
    }
    const segments = relPath.split('/');
    if (
      segments.some(
        (seg) =>
          seg.trim() === '' ||
          seg === '.' ||
          seg === '..' ||
          [...seg].some((ch) => ch.charCodeAt(0) < 0x20),
      )
    ) {
      throw new IsolatedInstallError(
        'INVALID_PAYLOAD',
        `Windows install payload is incomplete (unsafe path segment in host-capabilities.json: ${relPath})`,
      );
    }
    if (isReservedUpgradeControlName(segments[0])) {
      throw new IsolatedInstallError(
        'INVALID_PAYLOAD',
        `Windows install payload is incomplete (reserved control segment in host-capabilities.json: ${relPath})`,
      );
    }
    manifestByLowerPath.set(lowerRelPath, {
      path: relPath,
      bytes: expectedBytes,
      sha256: expectedSha256,
    });
    if (segments.length === 1 && WINDOWS_SETUP_ONLY_ROOT_SCRIPTS.has(segments[0].toLowerCase())) {
      continue;
    }
    if (segments.length > 1) {
      let dirPrefix = segments[0].toLowerCase();
      allowedDirectoryPrefixes.add(dirPrefix);
      for (let i = 1; i < segments.length - 1; i += 1) {
        dirPrefix = `${dirPrefix}/${segments[i].toLowerCase()}`;
        allowedDirectoryPrefixes.add(dirPrefix);
      }
    }
    const actual = byLowerPath.get(lowerRelPath);
    if (!actual || actual.bytes !== expectedBytes) {
      throw new IsolatedInstallError(
        'INVALID_PAYLOAD',
        `Windows install payload is incomplete (manifest runtime file ${relPath} expected ${expectedBytes} bytes, found ${
          actual ? actual.bytes : 'missing'
        })`,
      );
    }
    if (actual.sha256 !== expectedSha256) {
      throw new IsolatedInstallError(
        'INVALID_PAYLOAD',
        `Windows install payload is incomplete (SHA-256 digest mismatch for runtime file ${relPath}: expected ${expectedSha256}, found ${actual.sha256})`,
      );
    }
  }
  for (const requiredRel of WINDOWS_INSTALL_REQUIRED_FILES) {
    if (requiredRel.toLowerCase() === WINDOWS_HOST_CAPABILITIES_MANIFEST) {
      continue;
    }
    const declared = manifestByLowerPath.get(requiredRel.toLowerCase());
    if (!declared || declared.bytes <= 0) {
      throw new IsolatedInstallError(
        'INVALID_PAYLOAD',
        `Windows install payload is incomplete (required runtime file ${requiredRel} missing from host-capabilities.json)`,
      );
    }
  }
  for (const entry of snapshot.files) {
    const lowerPath = entry.path.toLowerCase();
    const slashIdx = lowerPath.indexOf('/');
    const topSegment = slashIdx >= 0 ? lowerPath.slice(0, slashIdx) : lowerPath;
    if (isReservedUpgradeControlName(topSegment)) {
      throw new IsolatedInstallError(
        'INVALID_PAYLOAD',
        `Windows install payload contains reserved upgrade control entry: ${entry.path}`,
      );
    }
    if (
      lowerPath === WINDOWS_HOST_CAPABILITIES_MANIFEST ||
      (slashIdx < 0 && WINDOWS_INSTALLER_ROOT_SCRIPTS.has(lowerPath))
    ) {
      continue;
    }
    if (!manifestByLowerPath.has(lowerPath)) {
      throw new IsolatedInstallError(
        'INVALID_PAYLOAD',
        `Windows install payload contains undeclared file outside host-capabilities.json: ${entry.path}`,
      );
    }
  }
  const verifyPayloadDirectoryClosure = (currentDir, relativePrefix = '') => {
    for (const entryName of readdirSync(currentDir)) {
      if (!relativePrefix && isReservedUpgradeControlName(entryName)) {
        throw new IsolatedInstallError(
          'INVALID_PAYLOAD',
          `Windows install payload contains reserved upgrade control entry: ${entryName}`,
        );
      }
      const relPath = relativePrefix ? `${relativePrefix}/${entryName}` : entryName;
      const fullPath = join(currentDir, entryName);
      const entryStat = lstatSync(fullPath);
      if (entryStat.isSymbolicLink()) {
        throw new IsolatedInstallError(
          'SYMLINK_FORBIDDEN',
          `Symlink forbidden in directory: ${fullPath}`,
        );
      }
      if (entryStat.isDirectory()) {
        if (!allowedDirectoryPrefixes.has(relPath.toLowerCase())) {
          throw new IsolatedInstallError(
            'INVALID_PAYLOAD',
            `Windows install payload contains undeclared directory outside host-capabilities.json: ${relPath}`,
          );
        }
        verifyPayloadDirectoryClosure(fullPath, relPath);
      }
    }
  };
  verifyPayloadDirectoryClosure(resolved);
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(resolved, 'resources', 'app', 'package.json'), 'utf8'));
  } catch (err) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Invalid resources/app/package.json in payload: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (pkg?.name !== '@joy-media/desktop' && pkg?.name !== 'joy-media') {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Invalid payload package name in resources/app/package.json: ${JSON.stringify(pkg?.name)}`,
    );
  }
  if (typeof pkg?.version !== 'string' || !SEMVER_RE.test(pkg.version)) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Invalid payload version in resources/app/package.json: ${JSON.stringify(pkg?.version)}`,
    );
  }
  const normalizedMain = normalizePackageMainRelativePath(pkg?.main);
  if (!normalizedMain) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Invalid payload main entrypoint in resources/app/package.json: ${JSON.stringify(pkg?.main)}`,
    );
  }
  const resolvedMainRelPath = `resources/app/${normalizedMain}`;
  const actualMainFile = byLowerPath.get(resolvedMainRelPath.toLowerCase());
  const declaredMainFile = manifestByLowerPath.get(resolvedMainRelPath.toLowerCase());
  if (
    resolvedMainRelPath !== 'resources/app/dist/main/electron-entry.js' ||
    !actualMainFile ||
    actualMainFile.bytes <= 0 ||
    !declaredMainFile ||
    declaredMainFile.bytes <= 0
  ) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Windows install payload main entrypoint ${JSON.stringify(pkg?.main)} (${resolvedMainRelPath}) does not resolve to a verified manifest-declared Electron entrypoint`,
    );
  }
  return {
    payloadRoot: resolved,
    version: pkg.version,
    fileCount: snapshot.files.length,
    files: snapshot.files,
  };
}

/**
 * Removes empty directories inside `rootDir` bottom-up without removing `rootDir` itself and
 * without traversing or deleting symbolic links / directory junctions.
 */
export function pruneEmptyDirectories(rootDir) {
  const resolvedRoot = resolve(rootDir);
  if (!existsSync(resolvedRoot)) return 0;
  const rootStat = lstatSync(resolvedRoot);
  if (rootStat.isSymbolicLink()) {
    throw new IsolatedInstallError(
      'SYMLINK_FORBIDDEN',
      `Symlink forbidden at prune root: ${resolvedRoot}`,
    );
  }
  if (!rootStat.isDirectory()) return 0;

  let removedCount = 0;
  const pruneChildren = (dirPath) => {
    for (const entryName of readdirSync(dirPath)) {
      const childPath = join(dirPath, entryName);
      const childStat = lstatSync(childPath);
      if (childStat.isSymbolicLink()) {
        continue;
      }
      if (childStat.isDirectory()) {
        pruneChildren(childPath);
        if (readdirSync(childPath).length === 0) {
          rmdirSync(childPath);
          removedCount += 1;
        }
      }
    }
  };
  pruneChildren(resolvedRoot);
  return removedCount;
}

function verifyPositiveInstalledJoyEvidenceWithMain(installRoot, errorCode = 'NOT_INSTALLED') {
  if (
    !isRegularNonSymlinkRelativeFile(installRoot, 'joy-media.exe', true) ||
    !isRegularNonSymlinkRelativeFile(installRoot, 'resources/app/package.json', true)
  ) {
    throw new IsolatedInstallError(
      errorCode,
      `Target is not a complete JOY Media installation: ${installRoot}`,
    );
  }
  const pkgPath = join(installRoot, 'resources', 'app', 'package.json');
  const pkgStat = lstatSync(pkgPath);
  if (pkgStat.size > 1024 * 1024) {
    throw new IsolatedInstallError(
      errorCode,
      `Installed resources/app/package.json exceeds maximum manifest size: ${pkgPath}`,
    );
  }
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    throw new IsolatedInstallError(
      errorCode,
      `Installed resources/app/package.json is malformed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (pkg?.name !== '@joy-media/desktop' && pkg?.name !== 'joy-media') {
    throw new IsolatedInstallError(
      errorCode,
      `Installed resources/app/package.json has unexpected name: ${JSON.stringify(pkg?.name)}`,
    );
  }
  if (typeof pkg?.version !== 'string' || !SEMVER_RE.test(pkg.version)) {
    throw new IsolatedInstallError(
      errorCode === 'UNINSTALL_REFUSED' ? 'UNINSTALL_REFUSED' : 'INVALID_PAYLOAD',
      `Installed resources/app/package.json has invalid version: ${JSON.stringify(pkg?.version)}`,
    );
  }
  const normalizedMain = normalizePackageMainRelativePath(pkg?.main);
  if (
    !normalizedMain ||
    !isRegularNonSymlinkRelativeFile(installRoot, `resources/app/${normalizedMain}`, true)
  ) {
    throw new IsolatedInstallError(
      errorCode === 'UNINSTALL_REFUSED' ? 'UNINSTALL_REFUSED' : 'INVALID_PAYLOAD',
      `Installed resources/app/package.json has invalid or missing main entrypoint: ${JSON.stringify(
        pkg?.main,
      )}`,
    );
  }
  return {
    version: pkg.version,
    normalizedMainRel: `resources/app/${normalizedMain}`,
  };
}

function verifyPositiveInstalledJoyEvidence(installRoot, errorCode = 'NOT_INSTALLED') {
  return verifyPositiveInstalledJoyEvidenceWithMain(installRoot, errorCode).version;
}

function readInstalledVersion(installRoot) {
  return verifyPositiveInstalledJoyEvidence(installRoot, 'NOT_INSTALLED');
}

function writeReceiptAtomic(installRoot, payloadInfo) {
  const receipt = {
    schemaVersion: 1,
    isolated: true,
    platform: 'win32',
    arch: 'x64',
    version: payloadInfo.version,
    installedAt: new Date().toISOString(),
    files: payloadInfo.files,
  };
  const target = join(installRoot, WINDOWS_INSTALL_RECEIPT);
  const tmp = join(
    installRoot,
    `.${WINDOWS_INSTALL_RECEIPT}.${randomBytes(6).toString('hex')}.tmp`,
  );
  writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  renameSync(tmp, target);
  return target;
}

/**
 * Installs a validated Windows x64 payload into an isolated `installRoot`, verifying user data in
 * `profileRoot` and `projectsRoot` remains untouched.
 */
export function installIsolatedWindowsApp({
  boundaryRoot,
  installRoot,
  profileRoot,
  projectsRoot,
  payloadRoot,
}) {
  const roots = assertDisjointSandboxRoots(boundaryRoot, installRoot, profileRoot, projectsRoot);
  const payload = validateWindowsInstallPayload(payloadRoot);

  if (existsSync(roots.installRoot)) {
    const existing = snapshotDirectoryDigests(roots.installRoot);
    if (existing.files.length > 0) {
      throw new IsolatedInstallError(
        'ALREADY_INSTALLED',
        `Isolated installRoot already contains files: ${roots.installRoot}`,
      );
    }
    rmSync(roots.installRoot, { recursive: true, force: true });
  }

  const preProfile = snapshotDirectoryDigests(roots.profileRoot);
  const preProjects = snapshotDirectoryDigests(roots.projectsRoot);

  const parentDir = dirname(roots.installRoot);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = join(parentDir, `.joy-install-stage-${randomBytes(6).toString('hex')}`);
  try {
    cpSync(payload.payloadRoot, stageDir, { recursive: true, dereference: false });
    const stagedSnapshot = snapshotDirectoryDigests(stageDir);
    assertSnapshotsEqual({ exists: true, files: payload.files }, stagedSnapshot, 'Staged payload');
    writeReceiptAtomic(stageDir, payload);
    renameSync(stageDir, roots.installRoot);
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }

  const postProfile = snapshotDirectoryDigests(roots.profileRoot);
  const postProjects = snapshotDirectoryDigests(roots.projectsRoot);
  assertSnapshotsEqual(preProfile, postProfile, 'User profile');
  assertSnapshotsEqual(preProjects, postProjects, 'User projects');

  const installedSnapshot = snapshotDirectoryDigests(roots.installRoot);
  return {
    ok: true,
    version: payload.version,
    installRoot: roots.installRoot,
    installedFileCount: installedSnapshot.files.length,
    fileDigests: payload.files,
    userDataPreserved: true,
  };
}

const OWNED_ROOT_METADATA_AND_SHIMS = [
  WINDOWS_HOST_CAPABILITIES_MANIFEST,
  WINDOWS_INSTALL_RECEIPT,
  'uninstall.cmd',
  'Setup-JoyMedia.ps1',
  'install.cmd',
  'joy.cmd',
  'joy-media.cmd',
];

const LEGACY_KNOWN_OWNED_FILES = Array.from(
  new Set([
    ...WINDOWS_INSTALL_REQUIRED_FILES,
    ...OWNED_ROOT_METADATA_AND_SHIMS,
    'd3dcompiler_47.dll',
    'dxcompiler.dll',
    'dxil.dll',
    'LICENSE',
    'LICENSES.chromium.html',
    'version',
    'vk_swiftshader.dll',
    'vk_swiftshader_icd.json',
    'vulkan-1.dll',
    'locales/en-US.pak',
  ]),
);

function assertEntryAbsent(entryPath, errorCode, message) {
  let exists = false;
  try {
    lstatSync(entryPath);
    exists = true;
  } catch (err) {
    if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) {
      throw err;
    }
  }
  if (exists) {
    throw new IsolatedInstallError(errorCode, message);
  }
}

function acquireInstallDirectoryLock(installRoot, errorCode) {
  const lockPath = join(installRoot, WINDOWS_UPGRADE_LOCK);
  try {
    const st = lstatSync(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new IsolatedInstallError(
        errorCode,
        `Refusing unsafe installer lock entry: ${lockPath}`,
      );
    }
  } catch (err) {
    if (err instanceof IsolatedInstallError) {
      throw err;
    }
    if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) {
      throw err;
    }
  }

  let lockFd;
  try {
    const exlockBit = process.platform === 'win32' ? 0x10000000 : 0;
    if (
      fsConstants &&
      typeof fsConstants.O_CREAT === 'number' &&
      typeof fsConstants.O_RDWR === 'number'
    ) {
      const baseFlags = fsConstants.O_CREAT | fsConstants.O_RDWR;
      try {
        lockFd = openSync(lockPath, baseFlags | exlockBit);
      } catch (flagErr) {
        if (
          exlockBit !== 0 &&
          flagErr &&
          typeof flagErr === 'object' &&
          flagErr.code === 'EINVAL'
        ) {
          lockFd = openSync(lockPath, baseFlags);
        } else {
          throw flagErr;
        }
      }
    } else {
      lockFd = existsSync(lockPath) ? openSync(lockPath, 'r+') : openSync(lockPath, 'w+');
    }
  } catch (err) {
    if (
      err &&
      typeof err === 'object' &&
      'code' in err &&
      (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')
    ) {
      throw new IsolatedInstallError(
        errorCode,
        `Refusing to modify ${installRoot} while another installer or uninstaller holds ${WINDOWS_UPGRADE_LOCK}.`,
      );
    }
    throw err;
  }

  let released = false;
  return ({ requireCleanRemove = false } = {}) => {
    if (released) return;
    released = true;
    try {
      closeSync(lockFd);
    } catch (closeErr) {
      if (requireCleanRemove) {
        throw closeErr;
      }
    }
    try {
      const st = lstatSync(lockPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        rmSync(lockPath, { force: false });
      } else if (requireCleanRemove) {
        throw new IsolatedInstallError(
          errorCode,
          `Unexpected non-regular installer lock entry during release: ${lockPath}`,
        );
      }
    } catch (rmErr) {
      if (rmErr && typeof rmErr === 'object' && 'code' in rmErr && rmErr.code === 'ENOENT') {
        return;
      }
      if (requireCleanRemove) {
        throw rmErr;
      }
    }
  };
}

function validateSafeOwnedRelativeFilePath(rel, sourceLabel, errorCode) {
  if (
    typeof rel !== 'string' ||
    rel.length === 0 ||
    rel.startsWith('/') ||
    rel.endsWith('/') ||
    rel.includes('\\') ||
    rel.includes(':')
  ) {
    throw new IsolatedInstallError(
      errorCode,
      `Refusing operation due to invalid path in ${sourceLabel}: ${JSON.stringify(rel)}`,
    );
  }
  const segments = rel.split('/');
  if (
    segments.some((seg) => !isSafeRelativeSegment(seg)) ||
    isReservedUpgradeControlName(segments[0])
  ) {
    throw new IsolatedInstallError(
      errorCode,
      `Refusing operation due to unsafe segment in ${sourceLabel}: ${rel}`,
    );
  }
  return rel;
}

function parseInventoryRelativeFilePaths(installRoot, manifestFileName, errorCode) {
  const manifestPath = join(installRoot, manifestFileName);
  let st;
  try {
    st = lstatSync(manifestPath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
    throw new IsolatedInstallError(
      errorCode,
      `Refusing operation because ${manifestFileName} is unsafe or empty: ${manifestPath}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new IsolatedInstallError(
      errorCode,
      `Refusing operation because ${manifestFileName} is malformed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray(parsed.files) ||
    parsed.files.length === 0
  ) {
    throw new IsolatedInstallError(
      errorCode,
      `Refusing operation because ${manifestFileName} contains no valid files list: ${manifestPath}`,
    );
  }
  const relFiles = [];
  for (const item of parsed.files) {
    const rel = validateSafeOwnedRelativeFilePath(item?.path, manifestFileName, errorCode);
    relFiles.push(rel);
  }
  return relFiles;
}

function collectOwnedRelativeFilesForInstalledApp(installRoot, normalizedMainRel, errorCode) {
  const hostCapFiles = parseInventoryRelativeFilePaths(
    installRoot,
    WINDOWS_HOST_CAPABILITIES_MANIFEST,
    errorCode,
  );
  const receiptFiles = parseInventoryRelativeFilePaths(
    installRoot,
    WINDOWS_INSTALL_RECEIPT,
    errorCode,
  );
  const rawList =
    hostCapFiles !== null || receiptFiles !== null
      ? [
          ...(hostCapFiles ?? []),
          ...(receiptFiles ?? []),
          ...OWNED_ROOT_METADATA_AND_SHIMS,
          normalizedMainRel,
        ]
      : [...LEGACY_KNOWN_OWNED_FILES, normalizedMainRel];

  const byLower = new Map();
  for (const rel of rawList) {
    if (!rel) continue;
    const lower = rel.toLowerCase();
    if (!byLower.has(lower)) {
      byLower.set(lower, rel);
    }
  }
  return byLower;
}

function pruneEmptyAncestorDirsUnderRoot(rootDir, relativeFilePaths) {
  const candidateDirs = new Map();
  for (const rel of relativeFilePaths) {
    const segments = rel.split('/').filter(Boolean);
    if (segments.length > 1) {
      let prefix = segments[0];
      candidateDirs.set(prefix.toLowerCase(), prefix);
      for (let i = 1; i < segments.length - 1; i += 1) {
        prefix = `${prefix}/${segments[i]}`;
        candidateDirs.set(prefix.toLowerCase(), prefix);
      }
    }
  }
  const sortedDirs = [...candidateDirs.values()].sort((a, b) => b.length - a.length);
  for (const relDir of sortedDirs) {
    const dirPath = join(rootDir, ...relDir.split('/'));
    if (!existsSync(dirPath)) continue;
    const st = lstatSync(dirPath);
    if (!st.isSymbolicLink() && st.isDirectory() && readdirSync(dirPath).length === 0) {
      rmdirSync(dirPath);
    }
  }
}

/**
 * Atomically upgrades an existing isolated Windows x64 installation to `payloadRoot` using
 * file-level ownership so unowned user files (such as `resources/user-note.txt`) and preserved
 * `.joy-upgrade-backup-*` directories remain untouched, rolling back to the prior installation
 * if a mid-update fault is injected or occurs, and verifying user data hashes.
 */
export function upgradeIsolatedWindowsApp({
  boundaryRoot,
  installRoot,
  profileRoot,
  projectsRoot,
  payloadRoot,
  expectedFromVersion,
  injectFault,
}) {
  const roots = assertDisjointSandboxRoots(boundaryRoot, installRoot, profileRoot, projectsRoot);
  assertIsolatedSandboxTarget(roots.installRoot, boundaryRoot, { mustExist: true });

  const releaseLock = acquireInstallDirectoryLock(roots.installRoot, 'UPGRADE_FAILED');
  const parentDir = dirname(roots.installRoot);
  const token = randomBytes(6).toString('hex');
  const stageDir = join(parentDir, `.joy-upgrade-stage-${token}`);
  const backupDir = join(parentDir, `.joy-upgrade-backup-${token}`);

  let preInstall;
  let preProfile;
  let preProjects;
  let previousVersion = 'unknown';
  let payload;
  const backedUpRelFiles = [];
  const placedRelFiles = [];
  let lockReleased = false;

  try {
    assertEntryAbsent(
      join(roots.installRoot, WINDOWS_UPGRADE_JOURNAL),
      'UPGRADE_FAILED',
      `Refusing to upgrade ${roots.installRoot} while an unrecovered upgrade journal is present.`,
    );
    assertEntryAbsent(
      join(roots.installRoot, WINDOWS_UNINSTALL_JOURNAL),
      'UPGRADE_FAILED',
      `Refusing to upgrade ${roots.installRoot} while a pending uninstall journal is present; complete uninstall first.`,
    );

    preInstall = snapshotDirectoryDigests(roots.installRoot, {
      ignoreRootEntryNames: [WINDOWS_UPGRADE_LOCK],
    });
    preProfile = snapshotDirectoryDigests(roots.profileRoot);
    preProjects = snapshotDirectoryDigests(roots.projectsRoot);
    const installedEvidence = verifyPositiveInstalledJoyEvidenceWithMain(
      roots.installRoot,
      'NOT_INSTALLED',
    );
    previousVersion = installedEvidence.version;
    if (expectedFromVersion !== undefined && previousVersion !== expectedFromVersion) {
      throw new IsolatedInstallError(
        'VERSION_MISMATCH',
        `Expected installed version ${expectedFromVersion}, found ${previousVersion}.`,
      );
    }
    payload = validateWindowsInstallPayload(payloadRoot);

    const priorOwnedByLower = collectOwnedRelativeFilesForInstalledApp(
      roots.installRoot,
      installedEvidence.normalizedMainRel,
      'UPGRADE_FAILED',
    );

    const ownedPresentRelFiles = [];
    const unownedPresentRelFiles = [];
    const allLiveRelDirs = [];
    const ownedLiveAncestorDirsLower = new Set();

    const walkExistingInstall = (currentDir, prefix = '') => {
      for (const entryName of readdirSync(currentDir).sort()) {
        if (!prefix) {
          const lowerTop = entryName.toLowerCase();
          if (lowerTop === WINDOWS_UPGRADE_LOCK) {
            continue;
          }
          if (lowerTop.startsWith('.joy-upgrade-backup-')) {
            const bStat = lstatSync(join(currentDir, entryName));
            if (bStat.isSymbolicLink() || !bStat.isDirectory()) {
              throw new IsolatedInstallError(
                'UPGRADE_FAILED',
                `Refusing upgrade with unsafe backup entry: ${join(currentDir, entryName)}`,
              );
            }
            continue;
          }
          if (isReservedUpgradeControlName(entryName)) {
            throw new IsolatedInstallError(
              'UPGRADE_FAILED',
              `Refusing upgrade with unexpected control entry '${entryName}' in ${roots.installRoot}`,
            );
          }
        }
        const rel = prefix ? `${prefix}/${entryName}` : entryName;
        const full = join(currentDir, entryName);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) {
          throw new IsolatedInstallError(
            'SYMLINK_FORBIDDEN',
            `Symlink forbidden in installation directory: ${full}`,
          );
        }
        if (st.isDirectory()) {
          allLiveRelDirs.push(rel);
          walkExistingInstall(full, rel);
        } else if (st.isFile()) {
          if (priorOwnedByLower.has(rel.toLowerCase())) {
            ownedPresentRelFiles.push(rel);
            const segs = rel.split('/');
            if (segs.length > 1) {
              let anc = segs[0].toLowerCase();
              ownedLiveAncestorDirsLower.add(anc);
              for (let i = 1; i < segs.length - 1; i += 1) {
                anc = `${anc}/${segs[i].toLowerCase()}`;
                ownedLiveAncestorDirsLower.add(anc);
              }
            }
          } else {
            unownedPresentRelFiles.push(rel);
          }
        } else {
          throw new IsolatedInstallError('UPGRADE_FAILED', `Unsupported entry at ${full}`);
        }
      }
    };
    walkExistingInstall(roots.installRoot);

    if (injectFault === 'during-stage') {
      mkdirSync(stageDir, { recursive: true });
      writeFileSync(join(stageDir, 'partial-staged.tmp'), 'interrupted-stage', 'utf8');
      throw new Error('Simulated mid-stage update interruption');
    }

    cpSync(payload.payloadRoot, stageDir, { recursive: true, dereference: false });
    const stagedSnapshot = snapshotDirectoryDigests(stageDir);
    assertSnapshotsEqual({ exists: true, files: payload.files }, stagedSnapshot, 'Upgrade stage');
    writeReceiptAtomic(stageDir, payload);
    const stagedWithReceipt = snapshotDirectoryDigests(stageDir);

    const incomingFilesLower = new Set();
    const incomingDirPrefixesLower = new Set();
    for (const f of stagedWithReceipt.files) {
      const lowerRel = f.path.toLowerCase();
      incomingFilesLower.add(lowerRel);
      const segs = lowerRel.split('/');
      if (segs.length > 1) {
        let dirPref = segs[0];
        incomingDirPrefixesLower.add(dirPref);
        for (let i = 1; i < segs.length - 1; i += 1) {
          dirPref = `${dirPref}/${segs[i]}`;
          incomingDirPrefixesLower.add(dirPref);
        }
      }
    }

    for (const unownedRel of unownedPresentRelFiles) {
      const lowerUnowned = unownedRel.toLowerCase();
      if (incomingFilesLower.has(lowerUnowned) || incomingDirPrefixesLower.has(lowerUnowned)) {
        throw new IsolatedInstallError(
          'UPGRADE_FAILED',
          `Refusing to overwrite unowned file in installation directory: ${unownedRel}`,
        );
      }
      const segs = lowerUnowned.split('/');
      if (segs.length > 1) {
        let anc = segs[0];
        if (incomingFilesLower.has(anc)) {
          throw new IsolatedInstallError(
            'UPGRADE_FAILED',
            `Refusing to overwrite unowned file '${unownedRel}' with incoming file '${anc}'`,
          );
        }
        for (let i = 1; i < segs.length - 1; i += 1) {
          anc = `${anc}/${segs[i]}`;
          if (incomingFilesLower.has(anc)) {
            throw new IsolatedInstallError(
              'UPGRADE_FAILED',
              `Refusing to overwrite unowned file '${unownedRel}' with incoming file '${anc}'`,
            );
          }
        }
      }
    }
    for (const liveDirRel of allLiveRelDirs) {
      const lowerDir = liveDirRel.toLowerCase();
      if (!ownedLiveAncestorDirsLower.has(lowerDir) && incomingFilesLower.has(lowerDir)) {
        throw new IsolatedInstallError(
          'UPGRADE_FAILED',
          `Refusing to overwrite unowned directory in installation directory: ${liveDirRel}`,
        );
      }
    }

    if (typeof injectFault === 'function') {
      injectFault('before-swap', { stageDir, installRoot: roots.installRoot });
    }

    mkdirSync(backupDir, { recursive: true });
    for (const ownedRel of ownedPresentRelFiles) {
      const srcPath = join(roots.installRoot, ...ownedRel.split('/'));
      const bakPath = join(backupDir, ...ownedRel.split('/'));
      mkdirSync(dirname(bakPath), { recursive: true });
      renameSync(srcPath, bakPath);
      backedUpRelFiles.push(ownedRel);
    }
    pruneEmptyAncestorDirsUnderRoot(roots.installRoot, backedUpRelFiles);

    if (injectFault === 'after-backup-swap') {
      writeFileSync(join(roots.installRoot, 'partial-corrupt.tmp'), 'interrupted-replace', 'utf8');
      placedRelFiles.push('partial-corrupt.tmp');
      throw new Error('Simulated mid-replacement update interruption');
    }

    for (const stagedEntry of stagedWithReceipt.files) {
      const srcPath = join(stageDir, ...stagedEntry.path.split('/'));
      const dstPath = join(roots.installRoot, ...stagedEntry.path.split('/'));
      mkdirSync(dirname(dstPath), { recursive: true });
      renameSync(srcPath, dstPath);
      placedRelFiles.push(stagedEntry.path);
    }

    if (typeof injectFault === 'function') {
      injectFault('after-replace', { backupDir, installRoot: roots.installRoot });
    }

    const installedVersion = readInstalledVersion(roots.installRoot);
    if (installedVersion !== payload.version) {
      throw new Error(
        `Upgraded version mismatch: expected ${payload.version}, found ${installedVersion}`,
      );
    }

    for (const backedRel of backedUpRelFiles) {
      removeRegularNonSymlinkRelativeFileIfPresent(backupDir, backedRel);
    }
    pruneEmptyDirectories(backupDir);
    if (existsSync(backupDir)) {
      rmdirSync(backupDir);
    }
    pruneEmptyDirectories(stageDir);
    if (existsSync(stageDir)) {
      rmdirSync(stageDir);
    }

    releaseLock({ requireCleanRemove: true });
    lockReleased = true;
  } catch (error) {
    if (
      error instanceof IsolatedInstallError &&
      (error.code === 'NOT_INSTALLED' ||
        error.code === 'VERSION_MISMATCH' ||
        error.code === 'INVALID_PAYLOAD' ||
        error.code === 'SYMLINK_FORBIDDEN') &&
      backedUpRelFiles.length === 0 &&
      placedRelFiles.length === 0
    ) {
      rmSync(stageDir, { recursive: true, force: true });
      rmSync(backupDir, { recursive: true, force: true });
      if (!lockReleased) {
        releaseLock();
        lockReleased = true;
      }
      throw error;
    }

    let rolledBack = true;
    for (let i = placedRelFiles.length - 1; i >= 0; i -= 1) {
      const placedRel = placedRelFiles[i];
      try {
        removeRegularNonSymlinkRelativeFileIfPresent(roots.installRoot, placedRel);
      } catch {
        rolledBack = false;
      }
    }
    pruneEmptyAncestorDirsUnderRoot(roots.installRoot, placedRelFiles);

    for (let i = backedUpRelFiles.length - 1; i >= 0; i -= 1) {
      const backedRel = backedUpRelFiles[i];
      const bakPath = join(backupDir, ...backedRel.split('/'));
      const dstPath = join(roots.installRoot, ...backedRel.split('/'));
      try {
        if (existsSync(bakPath)) {
          mkdirSync(dirname(dstPath), { recursive: true });
          renameSync(bakPath, dstPath);
        }
      } catch {
        rolledBack = false;
      }
    }
    rmSync(stageDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
    if (!lockReleased) {
      releaseLock();
      lockReleased = true;
    }

    if (
      error instanceof IsolatedInstallError &&
      backedUpRelFiles.length === 0 &&
      placedRelFiles.length === 0 &&
      /Refusing to (?:overwrite unowned|upgrade)/i.test(error.message)
    ) {
      if (preInstall) {
        const restoredInstall = snapshotDirectoryDigests(roots.installRoot);
        assertSnapshotsEqual(preInstall, restoredInstall, 'Unmodified installation');
      }
      throw error;
    }

    const restoredInstall = snapshotDirectoryDigests(roots.installRoot);
    const postProfile = snapshotDirectoryDigests(roots.profileRoot);
    const postProjects = snapshotDirectoryDigests(roots.projectsRoot);
    assertSnapshotsEqual(preInstall, restoredInstall, 'Rolled-back installation');
    assertSnapshotsEqual(preProfile, postProfile, 'User profile after rollback');
    assertSnapshotsEqual(preProjects, postProjects, 'User projects after rollback');

    const leftovers = readdirSync(parentDir).filter(
      (name) => name.startsWith('.joy-upgrade-stage-') || name.startsWith('.joy-upgrade-backup-'),
    );
    if (leftovers.length > 0) {
      throw new IsolatedInstallError(
        'UPGRADE_FAILED',
        `Rollback left staging remnants: ${leftovers.join(', ')}`,
        { rolledBack: false, leftovers },
      );
    }

    throw new IsolatedInstallError(
      'UPGRADE_FAILED',
      `Upgrade from ${previousVersion} to ${payload ? payload.version : 'target'} interrupted and atomically rolled back: ${
        error instanceof Error ? error.message : String(error)
      }`,
      {
        rolledBack,
        restoredVersion: readInstalledVersion(roots.installRoot),
        previousVersion,
        targetVersion: payload ? payload.version : undefined,
        userDataPreserved: true,
      },
    );
  } finally {
    if (!lockReleased) {
      releaseLock();
    }
  }

  const postProfile = snapshotDirectoryDigests(roots.profileRoot);
  const postProjects = snapshotDirectoryDigests(roots.projectsRoot);
  assertSnapshotsEqual(preProfile, postProfile, 'User profile after upgrade');
  assertSnapshotsEqual(preProjects, postProjects, 'User projects after upgrade');

  const leftovers = readdirSync(parentDir).filter(
    (name) => name.startsWith('.joy-upgrade-stage-') || name.startsWith('.joy-upgrade-backup-'),
  );
  if (leftovers.length > 0) {
    throw new IsolatedInstallError(
      'UPGRADE_FAILED',
      `Upgrade left staging remnants: ${leftovers.join(', ')}`,
    );
  }

  return {
    ok: true,
    previousVersion,
    currentVersion: payload.version,
    rolledBack: false,
    installFileCount: payload.fileCount,
    userDataPreserved: true,
    profileDigestsAfter: postProfile.files,
    projectsDigestsAfter: postProjects.files,
  };
}

function getUninstallDeletionPriority(relPath, extraMainRelLower = null) {
  const lower = relPath.toLowerCase();
  if (lower === 'uninstall.cmd') return 40;
  if (lower === 'joy-media.exe') return 32;
  if (lower === 'resources/app/package.json') return 31;
  if (
    lower === 'resources/app/dist/main/electron-entry.js' ||
    (extraMainRelLower && lower === extraMainRelLower)
  ) {
    return 30;
  }
  if (lower === WINDOWS_HOST_CAPABILITIES_MANIFEST || lower === WINDOWS_INSTALL_RECEIPT) {
    return 20;
  }
  if (
    lower === 'setup-joymedia.ps1' ||
    lower === 'install.cmd' ||
    lower === 'joy.cmd' ||
    lower === 'joy-media.cmd'
  ) {
    return 10;
  }
  return 0;
}

function orderOwnedFilesForSafeUninstall(relPaths, extraMainRel = null) {
  const byLower = new Map();
  for (const rel of relPaths) {
    if (!rel) continue;
    const lower = rel.toLowerCase();
    if (!byLower.has(lower)) {
      byLower.set(lower, rel);
    }
  }
  const extraMainLower = extraMainRel ? extraMainRel.toLowerCase() : null;
  return [...byLower.values()].sort((a, b) => {
    const pa = getUninstallDeletionPriority(a, extraMainLower);
    const pb = getUninstallDeletionPriority(b, extraMainLower);
    if (pa !== pb) return pa - pb;
    return a.toLowerCase().localeCompare(b.toLowerCase());
  });
}

function parseValidatedUninstallJournal(installRoot) {
  const journalPath = join(installRoot, WINDOWS_UNINSTALL_JOURNAL);
  let st;
  try {
    st = lstatSync(journalPath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > 4 * 1024 * 1024) {
    throw new IsolatedInstallError(
      'UNINSTALL_REFUSED',
      `Refusing uninstall because ${WINDOWS_UNINSTALL_JOURNAL} is unsafe, empty, or oversized: ${journalPath}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(journalPath, 'utf8'));
  } catch (err) {
    throw new IsolatedInstallError(
      'UNINSTALL_REFUSED',
      `Refusing uninstall because ${WINDOWS_UNINSTALL_JOURNAL} is malformed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new IsolatedInstallError(
      'UNINSTALL_REFUSED',
      `Refusing uninstall because ${WINDOWS_UNINSTALL_JOURNAL} is not a JSON object: ${journalPath}`,
    );
  }
  const keys = Object.keys(parsed);
  if (
    keys.length !== 3 ||
    parsed.schemaVersion !== 1 ||
    parsed.product !== 'joy-media' ||
    !Array.isArray(parsed.ownedFiles) ||
    parsed.ownedFiles.length === 0
  ) {
    throw new IsolatedInstallError(
      'UNINSTALL_REFUSED',
      `Refusing uninstall because ${WINDOWS_UNINSTALL_JOURNAL} failed schema validation: ${journalPath}`,
    );
  }
  const validated = [];
  const lowerSet = new Set();
  for (const item of parsed.ownedFiles) {
    const rel = validateSafeOwnedRelativeFilePath(
      item,
      WINDOWS_UNINSTALL_JOURNAL,
      'UNINSTALL_REFUSED',
    );
    lowerSet.add(rel.toLowerCase());
    validated.push(rel);
  }
  if (!lowerSet.has('joy-media.exe') || !lowerSet.has('resources/app/package.json')) {
    throw new IsolatedInstallError(
      'UNINSTALL_REFUSED',
      `Refusing uninstall because ${WINDOWS_UNINSTALL_JOURNAL} is missing required JOY markers: ${journalPath}`,
    );
  }
  return orderOwnedFilesForSafeUninstall(validated);
}

function writeUninstallJournalAtomic(installRoot, orderedOwnedFiles) {
  const journalPath = join(installRoot, WINDOWS_UNINSTALL_JOURNAL);
  const tmpPath = join(
    installRoot,
    `${WINDOWS_UNINSTALL_JOURNAL_TEMP_PREFIX}${randomBytes(16).toString('hex')}`,
  );
  const body = `${JSON.stringify(
    {
      schemaVersion: 1,
      product: 'joy-media',
      ownedFiles: orderedOwnedFiles,
    },
    null,
    2,
  )}\n`;
  try {
    writeFileSync(tmpPath, body, 'utf8');
    renameSync(tmpPath, journalPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort temp journal cleanup.
    }
    throw err;
  }
}

function removeRegularNonSymlinkRelativeFileIfPresent(rootDir, relativePath) {
  const segments = relativePath.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => !isSafeRelativeSegment(seg))) {
    throw new IsolatedInstallError(
      'UNINSTALL_REFUSED',
      `Refusing to delete unsafe relative path: ${relativePath}`,
    );
  }
  let cursor = rootDir;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = join(cursor, segments[i]);
    let dirStat;
    try {
      dirStat = lstatSync(cursor);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        return false;
      }
      throw err;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new IsolatedInstallError(
        'UNINSTALL_REFUSED',
        `Refusing to traverse symlink or non-directory during uninstall: ${cursor}`,
      );
    }
  }
  const leafPath = join(cursor, segments[segments.length - 1]);
  let leafStat;
  try {
    leafStat = lstatSync(leafPath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
    throw new IsolatedInstallError(
      'UNINSTALL_REFUSED',
      `Refusing to delete symlink or directory at file path during uninstall: ${leafPath}`,
    );
  }
  rmSync(leafPath, { force: false });
  return true;
}

/**
 * Uninstalls an isolated Windows x64 JOY Media installation from `installRoot` using file-level
 * ownership, exclusive `.joy-upgrade.lock` holding, and persisted `.joy-uninstall-journal.json`
 * retry state while proving user `.joyproj` folders, owned media, profile databases, preserved
 * `.joy-upgrade-backup-*` directories, and unrelated files (including nested files like
 * `resources/user-note.txt`) under `installRoot` remain 100% intact.
 */
export function uninstallIsolatedWindowsApp({
  boundaryRoot,
  installRoot,
  profileRoot,
  projectsRoot,
}) {
  const roots = assertDisjointSandboxRoots(boundaryRoot, installRoot, profileRoot, projectsRoot);
  assertIsolatedSandboxTarget(roots.installRoot, boundaryRoot, { mustExist: true });

  const preProfile = snapshotDirectoryDigests(roots.profileRoot);
  const preProjects = snapshotDirectoryDigests(roots.projectsRoot);

  let preExistingLockFile = false;
  try {
    const lockStat = lstatSync(join(roots.installRoot, WINDOWS_UPGRADE_LOCK));
    if (!lockStat.isSymbolicLink() && lockStat.isFile()) {
      preExistingLockFile = true;
    }
  } catch {
    preExistingLockFile = false;
  }

  const releaseLock = acquireInstallDirectoryLock(roots.installRoot, 'UNINSTALL_REFUSED');
  let uninstallCompleted = false;
  let removedFilesCount = 0;

  try {
    assertEntryAbsent(
      join(roots.installRoot, WINDOWS_UPGRADE_JOURNAL),
      'UNINSTALL_REFUSED',
      `Refusing to uninstall ${roots.installRoot} while an unrecovered upgrade journal is present.`,
    );

    let orderedOwnedFiles = parseValidatedUninstallJournal(roots.installRoot);
    if (orderedOwnedFiles === null) {
      const { normalizedMainRel } = verifyPositiveInstalledJoyEvidenceWithMain(
        roots.installRoot,
        'UNINSTALL_REFUSED',
      );
      const ownedByLower = collectOwnedRelativeFilesForInstalledApp(
        roots.installRoot,
        normalizedMainRel,
        'UNINSTALL_REFUSED',
      );
      orderedOwnedFiles = orderOwnedFilesForSafeUninstall(
        [...ownedByLower.values()],
        normalizedMainRel,
      );
      writeUninstallJournalAtomic(roots.installRoot, orderedOwnedFiles);
    }

    for (const relPath of orderedOwnedFiles) {
      if (removeRegularNonSymlinkRelativeFileIfPresent(roots.installRoot, relPath)) {
        removedFilesCount += 1;
      }
    }

    // Clean up well-formed transient upgrade/uninstall artifacts while holding `.joy-upgrade.lock`
    // and NEVER touching `.joy-upgrade-backup-*`.
    for (const topName of readdirSync(roots.installRoot)) {
      const lower = topName.toLowerCase();
      if (lower === WINDOWS_UPGRADE_LOCK || lower === WINDOWS_UNINSTALL_JOURNAL) {
        continue;
      }
      const topFull = join(roots.installRoot, topName);
      if (
        (lower.startsWith('.joy-upgrade-journal.json.tmp-') &&
          /^[0-9a-f]{32}$/.test(lower.slice('.joy-upgrade-journal.json.tmp-'.length))) ||
        (lower.startsWith(WINDOWS_UNINSTALL_JOURNAL_TEMP_PREFIX) &&
          /^[0-9a-f]{32}$/.test(lower.slice(WINDOWS_UNINSTALL_JOURNAL_TEMP_PREFIX.length)))
      ) {
        const st = lstatSync(topFull);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new IsolatedInstallError(
            'UNINSTALL_REFUSED',
            `Refusing unsafe transient control file during uninstall: ${topFull}`,
          );
        }
        rmSync(topFull, { force: false });
        removedFilesCount += 1;
      } else if (
        (lower.startsWith('.joy-upgrade-stage-') &&
          /^[0-9a-f]{32}$/.test(lower.slice('.joy-upgrade-stage-'.length))) ||
        (lower.startsWith('.joy-upgrade-quarantine-') &&
          /^[0-9a-f]{32}$/.test(lower.slice('.joy-upgrade-quarantine-'.length)))
      ) {
        const st = lstatSync(topFull);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new IsolatedInstallError(
            'UNINSTALL_REFUSED',
            `Refusing unsafe transient control directory during uninstall: ${topFull}`,
          );
        }
        const removeNonSymlinkTree = (dirPath) => {
          for (const child of readdirSync(dirPath)) {
            const cp = join(dirPath, child);
            const cst = lstatSync(cp);
            if (cst.isSymbolicLink()) {
              throw new IsolatedInstallError(
                'UNINSTALL_REFUSED',
                `Refusing symlink inside transient control directory: ${cp}`,
              );
            }
            if (cst.isDirectory()) {
              removeNonSymlinkTree(cp);
            } else {
              rmSync(cp, { force: false });
              removedFilesCount += 1;
            }
          }
          rmdirSync(dirPath);
        };
        removeNonSymlinkTree(topFull);
      }
    }

    const journalStat = lstatSync(join(roots.installRoot, WINDOWS_UNINSTALL_JOURNAL));
    if (journalStat.isSymbolicLink() || !journalStat.isFile()) {
      throw new IsolatedInstallError(
        'UNINSTALL_REFUSED',
        `Refusing unsafe uninstall journal entry during retirement: ${join(roots.installRoot, WINDOWS_UNINSTALL_JOURNAL)}`,
      );
    }
    rmSync(join(roots.installRoot, WINDOWS_UNINSTALL_JOURNAL), { force: false });

    pruneEmptyAncestorDirsUnderRoot(roots.installRoot, orderedOwnedFiles);
    if (preExistingLockFile) {
      removedFilesCount += 1;
    }
    uninstallCompleted = true;
  } finally {
    releaseLock({ requireCleanRemove: uninstallCompleted });
  }

  if (existsSync(roots.installRoot) && readdirSync(roots.installRoot).length === 0) {
    rmdirSync(roots.installRoot);
  }

  const installRootStillExists = existsSync(roots.installRoot);
  const postProfile = snapshotDirectoryDigests(roots.profileRoot);
  const postProjects = snapshotDirectoryDigests(roots.projectsRoot);
  assertSnapshotsEqual(preProfile, postProfile, 'User profile after uninstall');
  assertSnapshotsEqual(preProjects, postProjects, 'User projects after uninstall');

  return {
    ok: true,
    removedInstallRoot: roots.installRoot,
    removedInstallBasename: basename(roots.installRoot),
    removedFilesCount,
    installRootExists: installRootStillExists,
    userDataPreserved: true,
    profileDigestsAfter: postProfile.files,
    projectsDigestsAfter: postProjects.files,
  };
}

/**
 * Generates the PowerShell installer script (`Setup-JoyMedia.ps1`) shipped inside the portable Windows zip.
 * Resolves paths via PowerShell's session provider, rejects overlapping/root/unrelated directories fail-closed,
 * stages new files before touching the live installation, and atomically swaps with rollback on failure so
 * upgrades never leave stale hashed renderer bundles or a broken half-installed app behind.
 */
const SETUP_WIN32_CSHARP_SOURCE = String.raw`using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace JoyMedia {
    public sealed class ParsedUpgradeJournal {
        public int SchemaVersion;
        public string Product;
        public string Mode;
        public string Phase;
        public string Token;
        public string StageDir;
        public string BackupDir;
        public string[] StageEntries;
        public Dictionary<string, string> StageDigests;
        public string[] ReplaceNames;
        public string[] PreExistingNames;
    }

    public sealed class ComputedUpgradeSwapPlan {
        public string[] StageEntries;
        public string[] PreExistingNames;
        public string[] ReplaceNames;
    }

    public static class SetupWin32Path {
        private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
        private const uint MOVEFILE_REPLACE_EXISTING = 0x00000001;
        private const uint MOVEFILE_WRITE_THROUGH = 0x00000008;
        private const string LockFileName = ".joy-upgrade.lock";
        private const string JournalFileName = ".joy-upgrade-journal.json";
        private const string JournalTempPrefix = ".joy-upgrade-journal.json.tmp-";
        private const string UninstallJournalFileName = ".joy-uninstall-journal.json";
        private const string UninstallJournalTempPrefix = ".joy-uninstall-journal.json.tmp-";
        private const string StageDirPrefix = ".joy-upgrade-stage-";
        private const string BackupDirPrefix = ".joy-upgrade-backup-";
        private const string QuarantineDirPrefix = ".joy-upgrade-quarantine-";
        private const string StageFingerprintsFileName = ".joy-stage-fingerprints.json";
        private const string StageMovedDirName = ".joy-moved";
        private const string HostCapabilitiesFileName = "host-capabilities.json";
        private const string InstallReceiptFileName = "install-receipt.json";
        private const string JoyExeRelativePath = "joy-media.exe";
        private const string JoyAppPackageJsonRelativePath = "resources/app/package.json";
        private const string JoyMainEntryRelativePath = "resources/app/dist/main/electron-entry.js";
        private const long MaxPackageJsonBytes = 1024 * 1024;
        private const long MaxManifestJsonBytes = 16 * 1024 * 1024;

        private static readonly string[] SetupOnlyRootScripts = new string[] {
            "Setup-JoyMedia.ps1",
            "install.cmd"
        };

        private sealed class HostCapabilityFileEntry {
            public string Path;
            public long Bytes;
            public string Sha256;
        }

        [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFileW(
            string lpFileName,
            uint dwDesiredAccess,
            FileShare dwShareMode,
            IntPtr lpSecurityAttributes,
            FileMode dwCreationDisposition,
            uint dwFlagsAndAttributes,
            IntPtr hTemplateFile);

        [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetFinalPathNameByHandleW(
            SafeFileHandle hFile,
            StringBuilder lpszFilePath,
            uint cchFilePath,
            uint dwFlags);

        [DllImport("kernel32.dll", EntryPoint = "MoveFileExW", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool MoveFileExW(
            string lpExistingFileName,
            string lpNewFileName,
            uint dwFlags);

        public static string ResolveExistingFinalPath(string existingPath) {
            using (SafeFileHandle handle = CreateFileW(
                existingPath,
                0,
                FileShare.ReadWrite | FileShare.Delete,
                IntPtr.Zero,
                FileMode.Open,
                FILE_FLAG_BACKUP_SEMANTICS,
                IntPtr.Zero))
            {
                if (handle == null || handle.IsInvalid) {
                    throw new IOException(
                        "Unable to open path handle for canonical resolution: " + existingPath,
                        Marshal.GetHRForLastWin32Error());
                }
                StringBuilder sb = new StringBuilder(512);
                uint len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
                if (len >= sb.Capacity) {
                    sb = new StringBuilder((int)len + 1);
                    len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
                }
                if (len == 0) {
                    throw new IOException(
                        "Unable to resolve canonical path: " + existingPath,
                        Marshal.GetHRForLastWin32Error());
                }
                string raw = sb.ToString(0, (int)len);
                if (raw.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) {
                    raw = @"\\" + raw.Substring(8);
                } else if (raw.StartsWith(@"\\?\", StringComparison.OrdinalIgnoreCase)) {
                    raw = raw.Substring(4);
                }
                return raw;
            }
        }

        public static void AtomicReplaceFile(string sourceTempPath, string destinationPath) {
            if (!MoveFileExW(sourceTempPath, destinationPath, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
                throw new IOException(
                    "Unable to atomically publish file: " + destinationPath,
                    Marshal.GetHRForLastWin32Error());
            }
        }

        public static void PublishJournalAtomically(string installDir, string journalJson) {
            string journalPath = Path.Combine(installDir, JournalFileName);
            FileAttributes existingAttrs;
            if (TryGetAttributes(journalPath, out existingAttrs)) {
                if ((existingAttrs & FileAttributes.Directory) != 0 ||
                    (existingAttrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Refusing to overwrite unsafe upgrade journal entry: " + journalPath);
                }
            }

            string tempPath = Path.Combine(
                installDir,
                JournalTempPrefix + Guid.NewGuid().ToString("N").ToLowerInvariant());
            byte[] bytes = new UTF8Encoding(false).GetBytes(journalJson);
            try {
                using (FileStream fs = new FileStream(
                    tempPath,
                    FileMode.CreateNew,
                    FileAccess.Write,
                    FileShare.None))
                {
                    fs.Write(bytes, 0, bytes.Length);
                    fs.Flush(true);
                }
                AtomicReplaceFile(tempPath, journalPath);
            } catch {
                try { if (File.Exists(tempPath)) File.Delete(tempPath); } catch { }
                throw;
            }
        }

        public static Dictionary<string, string> CreateEmptyStageDigests() {
            return new Dictionary<string, string>(StringComparer.Ordinal);
        }

        public static string CombineSafeRelativePath(string rootDir, string relativePath) {
            if (string.IsNullOrEmpty(rootDir)) {
                throw new InvalidOperationException("Root directory path must not be empty.");
            }
            string reason;
            if (!IsValidSafeRelativePayloadPath(relativePath, out reason)) {
                throw new InvalidOperationException(
                    "Invalid relative payload path '" + (relativePath ?? "<null>") + "': " + reason);
            }
            string[] segments = relativePath.Split('/');
            string cursor = rootDir;
            for (int i = 0; i < segments.Length; i++) {
                cursor = Path.Combine(cursor, segments[i]);
            }
            return cursor;
        }

        public static void EnsureSafeParentDirectories(string rootDir, string relativeFilePath) {
            FileAttributes rootAttrs;
            if (!TryGetAttributes(rootDir, out rootAttrs) ||
                (rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0) {
                throw new InvalidOperationException(
                    "Target root directory is missing or unsafe: " + rootDir);
            }
            string reason;
            if (!IsValidSafeRelativePayloadPath(relativeFilePath, out reason)) {
                throw new InvalidOperationException(
                    "Invalid relative payload path '" + (relativeFilePath ?? "<null>") + "': " + reason);
            }
            string[] segments = relativeFilePath.Split('/');
            string cursor = rootDir;
            for (int i = 0; i < segments.Length - 1; i++) {
                cursor = Path.Combine(cursor, segments[i]);
                FileAttributes attrs;
                if (!TryGetAttributes(cursor, out attrs)) {
                    Directory.CreateDirectory(cursor);
                    if (!TryGetAttributes(cursor, out attrs)) {
                        throw new IOException("Unable to create parent directory: " + cursor);
                    }
                }
                if ((attrs & FileAttributes.Directory) == 0 ||
                    (attrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Refusing to traverse non-directory or reparse ancestor: " + cursor);
                }
            }
        }

        public static void PruneEmptyAncestorDirectories(string rootDir, string[] relativeFilePaths) {
            if (string.IsNullOrEmpty(rootDir) || relativeFilePaths == null || relativeFilePaths.Length == 0) {
                return;
            }
            FileAttributes rootAttrs;
            if (!TryGetAttributes(rootDir, out rootAttrs) ||
                (rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0) {
                return;
            }
            Dictionary<string, string> candidateDirs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < relativeFilePaths.Length; i++) {
                string rel = relativeFilePaths[i];
                if (string.IsNullOrEmpty(rel)) continue;
                string[] segments = rel.Split(new char[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
                if (segments.Length > 1) {
                    string prefix = segments[0];
                    if (!candidateDirs.ContainsKey(prefix)) {
                        candidateDirs[prefix] = prefix;
                    }
                    for (int s = 1; s < segments.Length - 1; s++) {
                        prefix = prefix + "/" + segments[s];
                        if (!candidateDirs.ContainsKey(prefix)) {
                            candidateDirs[prefix] = prefix;
                        }
                    }
                }
            }
            List<string> orderedDirs = new List<string>(candidateDirs.Values);
            orderedDirs.Sort(delegate(string a, string b) {
                int cmp = b.Length.CompareTo(a.Length);
                return cmp != 0 ? cmp : StringComparer.OrdinalIgnoreCase.Compare(a, b);
            });
            for (int i = 0; i < orderedDirs.Count; i++) {
                string relDir = orderedDirs[i];
                string[] segments = relDir.Split('/');
                string cursor = rootDir;
                bool safeDirs = true;
                for (int s = 0; s < segments.Length; s++) {
                    if (!IsSafeSegment(segments[s])) {
                        safeDirs = false;
                        break;
                    }
                    cursor = Path.Combine(cursor, segments[s]);
                    FileAttributes attrs;
                    if (!TryGetAttributes(cursor, out attrs) ||
                        (attrs & FileAttributes.Directory) == 0 ||
                        (attrs & FileAttributes.ReparsePoint) != 0) {
                        safeDirs = false;
                        break;
                    }
                }
                if (!safeDirs) continue;
                if (Directory.GetFileSystemEntries(cursor).Length == 0) {
                    FileAttributes leafAttrs = File.GetAttributes(cursor);
                    if ((leafAttrs & FileAttributes.ReadOnly) != 0) {
                        File.SetAttributes(cursor, leafAttrs & ~FileAttributes.ReadOnly);
                    }
                    Directory.Delete(cursor, false);
                }
            }
        }

        public static bool RemoveRegularNonReparseRelativeFileIfPresent(string rootDir, string relativePath) {
            FileAttributes rootAttrs;
            if (!TryGetAttributes(rootDir, out rootAttrs)) return false;
            if ((rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0) {
                throw new InvalidOperationException(
                    "Refusing to delete relative file under unsafe root directory: " + rootDir);
            }
            string reason;
            if (!IsValidSafeRelativePayloadPath(relativePath, out reason)) {
                throw new InvalidOperationException(
                    "Refusing to delete unsafe relative path '" + (relativePath ?? "<null>") + "': " + reason);
            }
            string[] segments = relativePath.Split('/');
            string cursor = rootDir;
            for (int i = 0; i < segments.Length - 1; i++) {
                cursor = Path.Combine(cursor, segments[i]);
                FileAttributes dirAttrs;
                if (!TryGetAttributes(cursor, out dirAttrs)) {
                    return false;
                }
                if ((dirAttrs & FileAttributes.Directory) == 0 ||
                    (dirAttrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Refusing to traverse non-directory or reparse ancestor during cleanup: " + cursor);
                }
            }
            string leafPath = Path.Combine(cursor, segments[segments.Length - 1]);
            FileAttributes leafAttrs;
            if (!TryGetAttributes(leafPath, out leafAttrs)) {
                return false;
            }
            if ((leafAttrs & FileAttributes.Directory) != 0 ||
                (leafAttrs & FileAttributes.ReparsePoint) != 0) {
                throw new InvalidOperationException(
                    "Refusing to delete directory or reparse point at file path: " + leafPath);
            }
            if ((leafAttrs & FileAttributes.ReadOnly) != 0) {
                File.SetAttributes(leafPath, leafAttrs & ~FileAttributes.ReadOnly);
            }
            File.Delete(leafPath);
            return true;
        }

        public static void RetireCommittedBackupDirectoryScoped(string backupPath, string[] backupEntries) {
            FileAttributes bakAttrs;
            if (!TryGetAttributes(backupPath, out bakAttrs)) {
                return;
            }
            if ((bakAttrs & FileAttributes.Directory) == 0 ||
                (bakAttrs & FileAttributes.ReparsePoint) != 0) {
                throw new InvalidOperationException(
                    "Refusing to retire unsafe non-directory or reparse backup path: " + backupPath);
            }
            if (backupEntries != null) {
                for (int i = 0; i < backupEntries.Length; i++) {
                    RemoveRegularNonReparseRelativeFileIfPresent(backupPath, backupEntries[i]);
                }
                PruneEmptyAncestorDirectories(backupPath, backupEntries);
            }
            if ((bakAttrs & FileAttributes.ReadOnly) != 0) {
                File.SetAttributes(backupPath, bakAttrs & ~FileAttributes.ReadOnly);
            }
            Directory.Delete(backupPath, false);
        }

        public static void RetireStageDirectoryScoped(string stagePath, string[] stageEntries) {
            FileAttributes stgAttrs;
            if (!TryGetAttributes(stagePath, out stgAttrs)) {
                return;
            }
            if ((stgAttrs & FileAttributes.Directory) == 0 ||
                (stgAttrs & FileAttributes.ReparsePoint) != 0) {
                throw new InvalidOperationException(
                    "Refusing to retire unsafe non-directory or reparse stage path: " + stagePath);
            }
            string witnessPath = Path.Combine(stagePath, StageFingerprintsFileName);
            FileAttributes witnessAttrs;
            if (TryGetAttributes(witnessPath, out witnessAttrs)) {
                if ((witnessAttrs & FileAttributes.Directory) != 0 ||
                    (witnessAttrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Refusing to retire unsafe stage fingerprint witness: " + witnessPath);
                }
                if ((witnessAttrs & FileAttributes.ReadOnly) != 0) {
                    File.SetAttributes(witnessPath, witnessAttrs & ~FileAttributes.ReadOnly);
                }
                File.Delete(witnessPath);
            }
            string movedDir = Path.Combine(stagePath, StageMovedDirName);
            FileAttributes movedAttrs;
            if (TryGetAttributes(movedDir, out movedAttrs)) {
                if ((movedAttrs & FileAttributes.Directory) == 0 ||
                    (movedAttrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Refusing to retire unsafe stage move-witness directory: " + movedDir);
                }
                if (stageEntries != null) {
                    for (int i = 0; i < stageEntries.Length; i++) {
                        RemoveRegularNonReparseRelativeFileIfPresent(movedDir, stageEntries[i]);
                    }
                    PruneEmptyAncestorDirectories(movedDir, stageEntries);
                }
                if ((movedAttrs & FileAttributes.ReadOnly) != 0) {
                    File.SetAttributes(movedDir, movedAttrs & ~FileAttributes.ReadOnly);
                }
                Directory.Delete(movedDir, false);
            }
            if (stageEntries != null) {
                for (int i = 0; i < stageEntries.Length; i++) {
                    RemoveRegularNonReparseRelativeFileIfPresent(stagePath, stageEntries[i]);
                }
                PruneEmptyAncestorDirectories(stagePath, stageEntries);
            }
            if ((stgAttrs & FileAttributes.ReadOnly) != 0) {
                File.SetAttributes(stagePath, stgAttrs & ~FileAttributes.ReadOnly);
            }
            Directory.Delete(stagePath, false);
        }

        public static Dictionary<string, string> ComputeAndPersistStageFingerprints(
            string stageDir,
            string[] stagedNames)
        {
            Dictionary<string, string> digests = new Dictionary<string, string>(StringComparer.Ordinal);
            if (stagedNames != null) {
                for (int i = 0; i < stagedNames.Length; i++) {
                    string name = stagedNames[i];
                    digests[name] = ComputeEntryFingerprint(CombineSafeRelativePath(stageDir, name));
                }
            }

            string witnessPath = Path.Combine(stageDir, StageFingerprintsFileName);
            FileAttributes existingAttrs;
            if (TryGetAttributes(witnessPath, out existingAttrs)) {
                if ((existingAttrs & FileAttributes.Directory) != 0 ||
                    (existingAttrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Unsafe stage fingerprint witness entry: " + witnessPath);
                }
                if ((existingAttrs & FileAttributes.ReadOnly) != 0) {
                    File.SetAttributes(witnessPath, existingAttrs & ~FileAttributes.ReadOnly);
                }
            }

            StringBuilder sb = new StringBuilder(512);
            AppendJsonStringMap(sb, digests);
            sb.Append("\n");
            byte[] utf8 = new UTF8Encoding(false).GetBytes(sb.ToString());
            using (FileStream fs = new FileStream(
                witnessPath,
                FileMode.Create,
                FileAccess.Write,
                FileShare.None))
            {
                fs.Write(utf8, 0, utf8.Length);
                fs.Flush(true);
            }
            File.SetAttributes(witnessPath, FileAttributes.ReadOnly);
            return digests;
        }

        public static void RecordStageMoveIntent(string stageDir, string entryName, string expectedDigest) {
            string movedDir = Path.Combine(stageDir, StageMovedDirName);
            Directory.CreateDirectory(movedDir);
            FileAttributes movedDirAttrs;
            if (!TryGetAttributes(movedDir, out movedDirAttrs) ||
                (movedDirAttrs & FileAttributes.Directory) == 0 ||
                (movedDirAttrs & FileAttributes.ReparsePoint) != 0) {
                throw new InvalidOperationException(
                    "Unsafe stage move-witness directory: " + movedDir);
            }

            EnsureSafeParentDirectories(movedDir, entryName);
            string markerPath = CombineSafeRelativePath(movedDir, entryName);
            FileAttributes markerAttrs;
            if (TryGetAttributes(markerPath, out markerAttrs)) {
                if ((markerAttrs & FileAttributes.Directory) != 0 ||
                    (markerAttrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Unsafe stage move-witness entry: " + markerPath);
                }
                if ((markerAttrs & FileAttributes.ReadOnly) != 0) {
                    File.SetAttributes(markerPath, markerAttrs & ~FileAttributes.ReadOnly);
                }
            }

            byte[] markerBytes = new UTF8Encoding(false).GetBytes((expectedDigest ?? string.Empty) + "\n");
            using (FileStream fs = new FileStream(
                markerPath,
                FileMode.Create,
                FileAccess.Write,
                FileShare.None))
            {
                fs.Write(markerBytes, 0, markerBytes.Length);
                fs.Flush(true);
            }
        }

        public static void ClearStageMoveIntent(string stageDir, string entryName) {
            string movedDir = Path.Combine(stageDir, StageMovedDirName);
            FileAttributes movedAttrs;
            if (!TryGetAttributes(movedDir, out movedAttrs) ||
                (movedAttrs & FileAttributes.Directory) == 0 ||
                (movedAttrs & FileAttributes.ReparsePoint) != 0) {
                return;
            }
            RemoveRegularNonReparseRelativeFileIfPresent(movedDir, entryName);
            PruneEmptyAncestorDirectories(movedDir, new string[] { entryName });
            if (Directory.GetFileSystemEntries(movedDir).Length == 0) {
                if ((movedAttrs & FileAttributes.ReadOnly) != 0) {
                    File.SetAttributes(movedDir, movedAttrs & ~FileAttributes.ReadOnly);
                }
                Directory.Delete(movedDir, false);
            }
        }

        public static bool IsValidEntryFingerprintFormat(string digest) {
            if (string.IsNullOrEmpty(digest)) return false;
            if (digest.StartsWith("dir:sha256:", StringComparison.Ordinal)) {
                return digest.Length == 75 && IsLowerHex(digest.Substring(11), 64);
            }
            if (digest.StartsWith("dir:", StringComparison.Ordinal)) {
                return digest.Length == 68 && IsLowerHex(digest.Substring(4), 64);
            }
            if (digest.StartsWith("file:", StringComparison.Ordinal)) {
                int secondColon = digest.IndexOf(':', 5);
                if (secondColon <= 5 || digest.Length != secondColon + 1 + 64) {
                    return false;
                }
                string lenText = digest.Substring(5, secondColon - 5);
                if (lenText.Length > 1 && lenText[0] == '0') return false;
                for (int i = 0; i < lenText.Length; i++) {
                    if (lenText[i] < '0' || lenText[i] > '9') return false;
                }
                long parsedLen;
                if (!long.TryParse(lenText, NumberStyles.None, CultureInfo.InvariantCulture, out parsedLen) || parsedLen < 0) {
                    return false;
                }
                return IsLowerHex(digest.Substring(secondColon + 1), 64);
            }
            return false;
        }

        public static string ComputeEntryFingerprint(string entryPath) {
            FileAttributes attrs;
            if (!TryGetAttributes(entryPath, out attrs) || (attrs & FileAttributes.ReparsePoint) != 0) {
                throw new InvalidOperationException(
                    "Cannot fingerprint missing or reparse entry: " + entryPath);
            }
            if ((attrs & FileAttributes.Directory) == 0) {
                FileInfo fi = new FileInfo(entryPath);
                if (!fi.Exists || fi.Length < 0) {
                    throw new InvalidOperationException("Cannot fingerprint missing file: " + entryPath);
                }
                return "file:" + fi.Length.ToString(CultureInfo.InvariantCulture) + ":" + ComputeFileSha256Hex(entryPath);
            }

            List<string> lines = new List<string>();
            CollectDirectoryManifestLines(entryPath, string.Empty, lines);
            lines.Sort(StringComparer.Ordinal);
            byte[] manifestBytes = Encoding.UTF8.GetBytes(string.Concat(lines));
            using (SHA256 sha = SHA256.Create()) {
                return "dir:" + BytesToLowerHex(sha.ComputeHash(manifestBytes));
            }
        }

        public static string ValidateSwappingStageEvidenceOrError(
            string installDir,
            string stagePath,
            string backupPath,
            ParsedUpgradeJournal parsed,
            string[] requiredFiles,
            bool isFresh)
        {
            FileAttributes stageAttrs;
            if (!TryGetAttributes(stagePath, out stageAttrs) ||
                (stageAttrs & FileAttributes.Directory) == 0 ||
                (stageAttrs & FileAttributes.ReparsePoint) != 0) {
                return "swapping journal requires existing non-reparse stageDir";
            }

            string witnessPath = Path.Combine(stagePath, StageFingerprintsFileName);
            FileAttributes witnessAttrs;
            if (!TryGetAttributes(witnessPath, out witnessAttrs) ||
                (witnessAttrs & FileAttributes.Directory) != 0 ||
                (witnessAttrs & FileAttributes.ReparsePoint) != 0) {
                return "stageDir is missing valid .joy-stage-fingerprints.json witness";
            }
            FileInfo witnessInfo = new FileInfo(witnessPath);
            if (!witnessInfo.Exists || witnessInfo.Length <= 0) {
                return ".joy-stage-fingerprints.json is empty";
            }

            Dictionary<string, string> witnessDigests;
            try {
                string witnessJson = File.ReadAllText(witnessPath, Encoding.UTF8);
                if (!TryParseStringMapDocument(witnessJson, out witnessDigests) || witnessDigests == null) {
                    return ".joy-stage-fingerprints.json failed strict parsing";
                }
            } catch (Exception ex) {
                return "unable to read .joy-stage-fingerprints.json: " + ex.Message;
            }

            if (parsed.StageDigests == null ||
                witnessDigests.Count != parsed.StageEntries.Length ||
                parsed.StageDigests.Count != parsed.StageEntries.Length) {
                return ".joy-stage-fingerprints.json entry count does not match stageEntries";
            }

            HashSet<string> stageSet = new HashSet<string>(parsed.StageEntries, StringComparer.OrdinalIgnoreCase);
            HashSet<string> stageAncestorDirs = CollectStrictAncestorDirectories(parsed.StageEntries);
            HashSet<string> preExistingSet = new HashSet<string>(
                parsed.PreExistingNames ?? new string[0],
                StringComparer.OrdinalIgnoreCase);

            for (int i = 0; i < parsed.StageEntries.Length; i++) {
                string sName = parsed.StageEntries[i];
                string journalDigest;
                string witnessDigest;
                if (!parsed.StageDigests.TryGetValue(sName, out journalDigest) ||
                    !witnessDigests.TryGetValue(sName, out witnessDigest) ||
                    !string.Equals(journalDigest, witnessDigest, StringComparison.Ordinal)) {
                    return "stage fingerprint witness mismatch for '" + sName + "'";
                }
            }

            string stageTreeErr = ValidateStageTreeClosureOrError(stagePath, stageSet, stageAncestorDirs);
            if (stageTreeErr != null) {
                return stageTreeErr;
            }

            string movedRoot = Path.Combine(stagePath, StageMovedDirName);
            for (int i = 0; i < parsed.StageEntries.Length; i++) {
                string sName = parsed.StageEntries[i];
                string expectedDigest = parsed.StageDigests[sName];
                bool inStage;
                bool inStageDir;
                if (!TryGetSafeRelativeEntryPresence(stagePath, sName, out inStage, out inStageDir)) {
                    return "reparse or non-directory ancestor in stageDir for '" + sName + "'";
                }
                bool inInstall;
                bool inInstallDir;
                if (!TryGetSafeRelativeEntryPresence(installDir, sName, out inInstall, out inInstallDir)) {
                    return "reparse or non-directory ancestor in installDir for '" + sName + "'";
                }

                string stageEntryPath = CombineSafeRelativePath(stagePath, sName);
                string installEntryPath = CombineSafeRelativePath(installDir, sName);

                if (inStage) {
                    if (isFresh || !preExistingSet.Contains(sName)) {
                        if (inInstall) {
                            return "staged entry '" + sName + "' exists in both stageDir and installDir";
                        }
                    } else {
                        bool inBackup;
                        bool inBackupDir;
                        if (!TryGetSafeRelativeEntryPresence(backupPath, sName, out inBackup, out inBackupDir)) {
                            return "reparse or non-directory ancestor in backupDir for '" + sName + "'";
                        }
                        if (inBackup == inInstall) {
                            return "staged preExisting entry '" + sName + "' has inconsistent backup/install presence while present in stageDir";
                        }
                    }

                    string actualStageDigest;
                    try {
                        actualStageDigest = ComputeEntryFingerprint(stageEntryPath);
                    } catch (Exception ex) {
                        return "unable to fingerprint staged entry '" + sName + "': " + ex.Message;
                    }
                    if (!string.Equals(actualStageDigest, expectedDigest, StringComparison.Ordinal)) {
                        return "staged entry '" + sName + "' failed cryptographic fingerprint verification";
                    }
                } else {
                    if (!inInstall) {
                        return "staged entry '" + sName + "' is missing from both stageDir and installDir";
                    }
                    bool hasMovedMarker;
                    bool movedMarkerIsDir;
                    FileAttributes movedDirAttrs;
                    if (!TryGetAttributes(movedRoot, out movedDirAttrs) ||
                        (movedDirAttrs & FileAttributes.Directory) == 0 ||
                        (movedDirAttrs & FileAttributes.ReparsePoint) != 0 ||
                        !TryGetSafeRelativeEntryPresence(movedRoot, sName, out hasMovedMarker, out movedMarkerIsDir) ||
                        !hasMovedMarker ||
                        movedMarkerIsDir) {
                        return "live entry '" + sName + "' lacks .joy-moved witness in stageDir";
                    }
                    if (!isFresh && preExistingSet.Contains(sName)) {
                        bool inBackup;
                        bool inBackupDir;
                        if (!TryGetSafeRelativeEntryPresence(backupPath, sName, out inBackup, out inBackupDir) ||
                            !inBackup) {
                            return "preExisting entry '" + sName + "' is absent from stageDir and backupDir";
                        }
                    }

                    string actualInstallDigest;
                    try {
                        actualInstallDigest = ComputeEntryFingerprint(installEntryPath);
                    } catch (Exception ex) {
                        return "unable to fingerprint live entry '" + sName + "': " + ex.Message;
                    }
                    if (!string.Equals(actualInstallDigest, expectedDigest, StringComparison.Ordinal)) {
                        return "live entry '" + sName + "' does not match staged cryptographic fingerprint";
                    }
                }
            }

            if (!stageSet.Contains(HostCapabilitiesFileName)) {
                return "stageEntries must include host-capabilities.json";
            }
            bool stageHasManifest;
            bool stageManifestIsDir;
            if (!TryGetSafeRelativeEntryPresence(stagePath, HostCapabilitiesFileName, out stageHasManifest, out stageManifestIsDir)) {
                return "unsafe host-capabilities.json entry in stageDir";
            }
            string manifestRoot = stageHasManifest ? stagePath : installDir;
            HashSet<string> allowedRelFiles;
            HashSet<string> allowedTopNames;
            string manifestErr;
            if (!TryCollectManifestAllowedEntries(
                Path.Combine(manifestRoot, HostCapabilitiesFileName),
                requiredFiles,
                out allowedRelFiles,
                out allowedTopNames,
                out manifestErr))
            {
                return "staged host-capabilities.json failed validation: " + manifestErr;
            }
            for (int i = 0; i < parsed.StageEntries.Length; i++) {
                string sName = parsed.StageEntries[i];
                string sDigest = parsed.StageDigests[sName];
                bool isDirDigest = sDigest != null && sDigest.StartsWith("dir:", StringComparison.Ordinal);
                if (isDirDigest) {
                    if (sName.IndexOf('/') >= 0 || !allowedTopNames.Contains(sName)) {
                        return "stageEntries directory item '" + sName + "' is not declared in verified host-capabilities.json";
                    }
                } else if (!allowedRelFiles.Contains(sName)) {
                    return "stageEntries item '" + sName + "' is not declared in verified host-capabilities.json";
                }
            }

            return null;
        }

        public static string SerializeUpgradeJournal(
            int schemaVersion,
            string product,
            string mode,
            string phase,
            string token,
            string stageDir,
            string backupDir,
            string[] stageEntries,
            Dictionary<string, string> stageDigests,
            string[] replaceNames,
            string[] preExistingNames)
        {
            StringBuilder sb = new StringBuilder(1024);
            sb.Append("{\n");
            sb.Append("  \"schemaVersion\": ");
            sb.Append(schemaVersion.ToString(CultureInfo.InvariantCulture));
            sb.Append(",\n  \"product\": ");
            AppendJsonString(sb, product);
            sb.Append(",\n  \"mode\": ");
            AppendJsonString(sb, mode);
            sb.Append(",\n  \"phase\": ");
            AppendJsonString(sb, phase);
            sb.Append(",\n  \"token\": ");
            AppendJsonString(sb, token);
            sb.Append(",\n  \"stageDir\": ");
            AppendJsonString(sb, stageDir);
            sb.Append(",\n  \"backupDir\": ");
            AppendJsonString(sb, backupDir);
            sb.Append(",\n  \"stageEntries\": ");
            AppendJsonStringArray(sb, stageEntries);
            sb.Append(",\n  \"stageDigests\": ");
            AppendJsonStringMap(sb, stageDigests);
            sb.Append(",\n  \"replaceNames\": ");
            AppendJsonStringArray(sb, replaceNames);
            sb.Append(",\n  \"preExistingNames\": ");
            AppendJsonStringArray(sb, preExistingNames);
            sb.Append("\n}\n");
            return sb.ToString();
        }

        public static ParsedUpgradeJournal ParseUpgradeJournalOrNull(string jsonText) {
            if (string.IsNullOrWhiteSpace(jsonText)) return null;
            try {
                int pos = 0;
                if (jsonText.Length > 0 && jsonText[0] == '\uFEFF') pos = 1;
                SkipWhitespace(jsonText, ref pos);
                if (pos >= jsonText.Length || jsonText[pos] != '{') return null;
                pos++;

                ParsedUpgradeJournal parsed = new ParsedUpgradeJournal();
                HashSet<string> seenKeys = new HashSet<string>(StringComparer.Ordinal);
                SkipWhitespace(jsonText, ref pos);
                if (pos < jsonText.Length && jsonText[pos] == '}') return null;

                while (true) {
                    SkipWhitespace(jsonText, ref pos);
                    string key = ParseJsonString(jsonText, ref pos);
                    if (!seenKeys.Add(key)) return null;

                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length || jsonText[pos] != ':') return null;
                    pos++;
                    SkipWhitespace(jsonText, ref pos);

                    if (string.Equals(key, "schemaVersion", StringComparison.Ordinal)) {
                        long ver = ParseNonNegativeJsonInt64(jsonText, ref pos);
                        if (ver > int.MaxValue) return null;
                        parsed.SchemaVersion = (int)ver;
                    } else if (string.Equals(key, "product", StringComparison.Ordinal)) {
                        parsed.Product = ParseJsonString(jsonText, ref pos);
                    } else if (string.Equals(key, "mode", StringComparison.Ordinal)) {
                        parsed.Mode = ParseJsonString(jsonText, ref pos);
                    } else if (string.Equals(key, "phase", StringComparison.Ordinal)) {
                        parsed.Phase = ParseJsonString(jsonText, ref pos);
                    } else if (string.Equals(key, "token", StringComparison.Ordinal)) {
                        parsed.Token = ParseJsonString(jsonText, ref pos);
                    } else if (string.Equals(key, "stageDir", StringComparison.Ordinal)) {
                        parsed.StageDir = ParseJsonString(jsonText, ref pos);
                    } else if (string.Equals(key, "backupDir", StringComparison.Ordinal)) {
                        parsed.BackupDir = ParseJsonString(jsonText, ref pos);
                    } else if (string.Equals(key, "stageEntries", StringComparison.Ordinal)) {
                        parsed.StageEntries = ParseStringArray(jsonText, ref pos);
                    } else if (string.Equals(key, "stageDigests", StringComparison.Ordinal)) {
                        parsed.StageDigests = ParseStringMap(jsonText, ref pos);
                    } else if (string.Equals(key, "replaceNames", StringComparison.Ordinal)) {
                        parsed.ReplaceNames = ParseStringArray(jsonText, ref pos);
                    } else if (string.Equals(key, "preExistingNames", StringComparison.Ordinal)) {
                        parsed.PreExistingNames = ParseStringArray(jsonText, ref pos);
                    } else {
                        return null;
                    }

                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length) return null;
                    if (jsonText[pos] == '}') {
                        pos++;
                        break;
                    }
                    if (jsonText[pos] != ',') return null;
                    pos++;
                }

                SkipWhitespace(jsonText, ref pos);
                if (pos != jsonText.Length || seenKeys.Count != 11) return null;
                return parsed;
            } catch {
                return null;
            }
        }

        public static void VerifyHostCapabilitiesManifest(
            string rootDir,
            string contextLabel,
            string[] requiredFiles,
            bool strictPayloadClosure,
            bool allowRootInstallerScripts)
        {
            string manifestPath = Path.Combine(rootDir, HostCapabilitiesFileName);
            FileAttributes manifestAttrs;
            if (!TryGetAttributes(manifestPath, out manifestAttrs) ||
                (manifestAttrs & FileAttributes.Directory) != 0 ||
                (manifestAttrs & FileAttributes.ReparsePoint) != 0) {
                throw new InvalidOperationException(
                    contextLabel + " is incomplete (host-capabilities.json is missing or unsafe): " + rootDir);
            }
            FileInfo manifestInfo = new FileInfo(manifestPath);
            if (!manifestInfo.Exists || manifestInfo.Length <= 0) {
                throw new InvalidOperationException(
                    contextLabel + " is incomplete (host-capabilities.json is empty): " + rootDir);
            }

            List<HostCapabilityFileEntry> manifestFiles;
            string manifestText = File.ReadAllText(manifestPath, Encoding.UTF8);
            if (!TryParseHostCapabilitiesFiles(manifestText, out manifestFiles) ||
                manifestFiles == null ||
                manifestFiles.Count == 0) {
                throw new InvalidOperationException(
                    contextLabel + " is incomplete (host-capabilities.json is malformed or lists no files): " + rootDir);
            }

            Dictionary<string, HostCapabilityFileEntry> byRelPath =
                new Dictionary<string, HostCapabilityFileEntry>(StringComparer.OrdinalIgnoreCase);
            HashSet<string> allowedDirectoryPrefixes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            HashSet<string> verifiedDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            verifiedDirs.Add(rootDir);

            for (int i = 0; i < manifestFiles.Count; i++) {
                HostCapabilityFileEntry entry = manifestFiles[i];
                string relPath = entry.Path;
                long expectedBytes = entry.Bytes;
                string expectedSha256 = entry.Sha256;
                if (string.IsNullOrEmpty(relPath) ||
                    string.Equals(relPath, HostCapabilitiesFileName, StringComparison.OrdinalIgnoreCase) ||
                    relPath.IndexOf('\\') >= 0 ||
                    relPath.IndexOf(':') >= 0 ||
                    relPath[0] == '/' ||
                    relPath[relPath.Length - 1] == '/' ||
                    expectedBytes < 0 ||
                    !IsLowerHex(expectedSha256, 64)) {
                    throw new InvalidOperationException(
                        contextLabel + " is incomplete (invalid file entry '" + (relPath ?? "<null>") + "' in host-capabilities.json).");
                }
                if (byRelPath.ContainsKey(relPath)) {
                    throw new InvalidOperationException(
                        contextLabel + " is incomplete (duplicate path '" + relPath + "' in host-capabilities.json).");
                }

                string[] segments = relPath.Split('/');
                if (segments.Length == 0) {
                    throw new InvalidOperationException(
                        contextLabel + " is incomplete (empty path in host-capabilities.json).");
                }
                for (int s = 0; s < segments.Length; s++) {
                    if (!IsSafeSegment(segments[s])) {
                        throw new InvalidOperationException(
                            contextLabel + " is incomplete (invalid segment '" + segments[s] + "' in host-capabilities.json).");
                    }
                }
                if (IsReservedUpgradeControlName(segments[0])) {
                    throw new InvalidOperationException(
                        contextLabel + " is incomplete (reserved segment '" + segments[0] + "' in host-capabilities.json).");
                }
                if (segments.Length == 1 && IsSetupOnlyRootScript(segments[0])) {
                    if (allowRootInstallerScripts || !strictPayloadClosure) {
                        byRelPath[relPath] = entry;
                    }
                    continue;
                }
                byRelPath[relPath] = entry;
                if (segments.Length > 1) {
                    string dirPrefix = segments[0];
                    allowedDirectoryPrefixes.Add(dirPrefix);
                    for (int s = 1; s < segments.Length - 1; s++) {
                        dirPrefix = dirPrefix + "/" + segments[s];
                        allowedDirectoryPrefixes.Add(dirPrefix);
                    }
                }

                string cursor = rootDir;
                for (int s = 0; s < segments.Length; s++) {
                    cursor = Path.Combine(cursor, segments[s]);
                    if (s < segments.Length - 1) {
                        if (!verifiedDirs.Contains(cursor)) {
                            FileAttributes dirAttrs;
                            if (!TryGetAttributes(cursor, out dirAttrs) ||
                                (dirAttrs & FileAttributes.Directory) == 0 ||
                                (dirAttrs & FileAttributes.ReparsePoint) != 0) {
                                throw new InvalidOperationException(
                                    contextLabel + " is incomplete (missing or unsafe directory for '" + relPath + "').");
                            }
                            verifiedDirs.Add(cursor);
                        }
                    } else {
                        FileAttributes fileAttrs;
                        if (!TryGetAttributes(cursor, out fileAttrs) ||
                            (fileAttrs & FileAttributes.Directory) != 0 ||
                            (fileAttrs & FileAttributes.ReparsePoint) != 0) {
                            throw new InvalidOperationException(
                                contextLabel + " is incomplete (missing or unsafe runtime file '" + relPath + "').");
                        }
                        FileInfo fi = new FileInfo(cursor);
                        if (!fi.Exists || fi.Length != expectedBytes) {
                            throw new InvalidOperationException(
                                contextLabel + " is incomplete (size mismatch for runtime file '" + relPath + "').");
                        }
                        string actualSha256 = ComputeFileSha256Hex(cursor);
                        if (!string.Equals(actualSha256, expectedSha256, StringComparison.Ordinal)) {
                            throw new InvalidOperationException(
                                contextLabel + " is incomplete (SHA-256 digest mismatch for runtime file '" + relPath + "').");
                        }
                    }
                }
            }

            if (requiredFiles != null) {
                for (int i = 0; i < requiredFiles.Length; i++) {
                    string reqRel = requiredFiles[i];
                    if (string.Equals(reqRel, HostCapabilitiesFileName, StringComparison.OrdinalIgnoreCase)) {
                        continue;
                    }
                    HostCapabilityFileEntry found;
                    if (!byRelPath.TryGetValue(reqRel, out found) || found.Bytes <= 0) {
                        throw new InvalidOperationException(
                            contextLabel + " is incomplete (required runtime file '" + reqRel + "' is missing from host-capabilities.json).");
                    }
                }
            }

            string resolvedMainRelativePath;
            if (!IsValidJoyAppPackageManifest(rootDir, JoyAppPackageJsonRelativePath, out resolvedMainRelativePath)) {
                throw new InvalidOperationException(
                    contextLabel + " is incomplete (resources/app/package.json has missing, invalid, or unresolved main entrypoint): " + rootDir);
            }
            HostCapabilityFileEntry declaredMainEntry;
            if (!string.Equals(resolvedMainRelativePath, JoyMainEntryRelativePath, StringComparison.Ordinal) ||
                !byRelPath.TryGetValue(resolvedMainRelativePath, out declaredMainEntry) ||
                declaredMainEntry.Bytes <= 0) {
                throw new InvalidOperationException(
                    contextLabel + " is incomplete (resources/app/package.json main entrypoint '" +
                    resolvedMainRelativePath + "' does not resolve to verified Electron entrypoint '" +
                    JoyMainEntryRelativePath + "'): " + rootDir);
            }

            if (strictPayloadClosure) {
                VerifyStrictPayloadClosure(
                    rootDir,
                    contextLabel,
                    byRelPath,
                    allowedDirectoryPrefixes,
                    allowRootInstallerScripts);
            }
        }

        private static void VerifyStrictPayloadClosure(
            string rootDir,
            string contextLabel,
            Dictionary<string, HostCapabilityFileEntry> byRelPath,
            HashSet<string> allowedDirectoryPrefixes,
            bool allowRootInstallerScripts)
        {
            foreach (string topEntry in Directory.GetFileSystemEntries(rootDir)) {
                FileAttributes attrs;
                if (!TryGetAttributes(topEntry, out attrs) ||
                    (attrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        contextLabel + " contains missing or reparse entry: " + topEntry);
                }
                string name = Path.GetFileName(topEntry);
                if (IsReservedUpgradeControlName(name)) {
                    throw new InvalidOperationException(
                        contextLabel + " contains reserved upgrade control entry '" + name + "'.");
                }
                bool isDir = (attrs & FileAttributes.Directory) != 0;
                if (isDir) {
                    if (!allowedDirectoryPrefixes.Contains(name)) {
                        throw new InvalidOperationException(
                            contextLabel + " contains undeclared directory '" + name + "' outside host-capabilities.json.");
                    }
                    VerifyStrictNestedFilesDeclared(topEntry, name, contextLabel, byRelPath, allowedDirectoryPrefixes);
                } else {
                    if (string.Equals(name, HostCapabilitiesFileName, StringComparison.OrdinalIgnoreCase)) {
                        continue;
                    }
                    if (allowRootInstallerScripts && IsSetupOnlyRootScript(name)) {
                        continue;
                    }
                    if (!byRelPath.ContainsKey(name)) {
                        throw new InvalidOperationException(
                            contextLabel + " contains undeclared file '" + name + "' outside host-capabilities.json.");
                    }
                }
            }
        }

        private static void VerifyStrictNestedFilesDeclared(
            string currentDir,
            string relativePrefix,
            string contextLabel,
            Dictionary<string, HostCapabilityFileEntry> byRelPath,
            HashSet<string> allowedDirectoryPrefixes)
        {
            foreach (string child in Directory.GetFileSystemEntries(currentDir)) {
                FileAttributes attrs;
                if (!TryGetAttributes(child, out attrs) ||
                    (attrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        contextLabel + " contains missing or reparse entry: " + child);
                }
                string childName = Path.GetFileName(child);
                string childRel = relativePrefix + "/" + childName;
                if ((attrs & FileAttributes.Directory) != 0) {
                    if (!allowedDirectoryPrefixes.Contains(childRel)) {
                        throw new InvalidOperationException(
                            contextLabel + " contains undeclared directory '" + childRel + "' outside host-capabilities.json.");
                    }
                    VerifyStrictNestedFilesDeclared(child, childRel, contextLabel, byRelPath, allowedDirectoryPrefixes);
                } else if (!byRelPath.ContainsKey(childRel)) {
                    throw new InvalidOperationException(
                        contextLabel + " contains undeclared file '" + childRel + "' outside host-capabilities.json.");
                }
            }
        }

        public static string[] CollectVerifiedStagedRelativeFiles(
            string stageDir,
            string[] requiredFiles)
        {
            HashSet<string> allowedRelFiles;
            HashSet<string> allowedTopNames;
            string manifestErr;
            if (!TryCollectManifestAllowedEntries(
                Path.Combine(stageDir, HostCapabilitiesFileName),
                requiredFiles,
                out allowedRelFiles,
                out allowedTopNames,
                out manifestErr))
            {
                throw new InvalidOperationException(
                    "Staged installer payload host-capabilities.json failed validation: " + manifestErr);
            }

            List<string> stagedFiles = new List<string>();
            CollectVerifiedStagedRelativeFilesRecursive(stageDir, string.Empty, allowedRelFiles, stagedFiles);
            stagedFiles.Sort(StringComparer.OrdinalIgnoreCase);

            HashSet<string> validatedSet;
            string pathErr;
            string[] result = stagedFiles.ToArray();
            if (!TryValidateUniquePayloadPaths(result, true, out validatedSet, out pathErr)) {
                throw new InvalidOperationException(
                    "Staged installer payload relative paths failed validation: " + pathErr);
            }
            return result;
        }

        private static void CollectVerifiedStagedRelativeFilesRecursive(
            string currentDir,
            string relativePrefix,
            HashSet<string> allowedRelFiles,
            List<string> outFiles)
        {
            foreach (string child in Directory.GetFileSystemEntries(currentDir)) {
                FileAttributes attrs;
                if (!TryGetAttributes(child, out attrs) ||
                    (attrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Staged installer payload contains missing or reparse entry: " + child);
                }
                string name = Path.GetFileName(child);
                if (string.IsNullOrEmpty(relativePrefix) && IsReservedUpgradeControlName(name)) {
                    throw new InvalidOperationException(
                        "Staged installer payload contains reserved control entry '" + name + "'.");
                }
                string rel = string.IsNullOrEmpty(relativePrefix) ? name : (relativePrefix + "/" + name);
                if ((attrs & FileAttributes.Directory) != 0) {
                    string[] children = Directory.GetFileSystemEntries(child);
                    if (children.Length == 0) {
                        throw new InvalidOperationException(
                            "Staged installer payload contains undeclared empty directory '" + rel + "'.");
                    }
                    CollectVerifiedStagedRelativeFilesRecursive(child, rel, allowedRelFiles, outFiles);
                } else {
                    if (!allowedRelFiles.Contains(rel)) {
                        throw new InvalidOperationException(
                            "Staged installer payload contains undeclared file '" + rel + "' outside host-capabilities.json.");
                    }
                    outFiles.Add(rel);
                }
            }
        }

        public static ComputedUpgradeSwapPlan ComputeUpgradeSwapPlan(
            string installDir,
            string stageDir,
            string activeStageDirName,
            string[] requiredFiles,
            string[] ownedRootMetadataAndShims,
            string[] legacyKnownOwnedFiles)
        {
            string[] stageEntries = CollectVerifiedStagedRelativeFiles(stageDir, requiredFiles);

            if (!IsRegularNonReparseRelativeFile(installDir, JoyExeRelativePath, true)) {
                throw new InvalidOperationException(
                    "Existing installation is missing verified joy-media.exe: " + installDir);
            }
            string normalizedMainRel;
            if (!IsValidJoyAppPackageManifest(installDir, JoyAppPackageJsonRelativePath, out normalizedMainRel)) {
                throw new InvalidOperationException(
                    "Existing installation has missing or invalid resources/app/package.json or main entrypoint: " + installDir);
            }

            List<string> hostCapFiles = ParseInventoryRelativeFilePathsOrNull(installDir, HostCapabilitiesFileName);
            List<string> receiptFiles = ParseInventoryRelativeFilePathsOrNull(installDir, InstallReceiptFileName);

            HashSet<string> priorOwnedSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (hostCapFiles != null || receiptFiles != null) {
                if (hostCapFiles != null) {
                    for (int i = 0; i < hostCapFiles.Count; i++) priorOwnedSet.Add(hostCapFiles[i]);
                }
                if (receiptFiles != null) {
                    for (int i = 0; i < receiptFiles.Count; i++) priorOwnedSet.Add(receiptFiles[i]);
                }
                if (ownedRootMetadataAndShims != null) {
                    for (int i = 0; i < ownedRootMetadataAndShims.Length; i++) {
                        if (!string.IsNullOrEmpty(ownedRootMetadataAndShims[i])) {
                            priorOwnedSet.Add(ownedRootMetadataAndShims[i]);
                        }
                    }
                }
                priorOwnedSet.Add(normalizedMainRel);
            } else {
                if (legacyKnownOwnedFiles != null) {
                    for (int i = 0; i < legacyKnownOwnedFiles.Length; i++) {
                        if (!string.IsNullOrEmpty(legacyKnownOwnedFiles[i])) {
                            priorOwnedSet.Add(legacyKnownOwnedFiles[i]);
                        }
                    }
                }
                priorOwnedSet.Add(normalizedMainRel);
            }

            List<string> ownedPresentRelFiles = new List<string>();
            List<string> unownedPresentRelFiles = new List<string>();
            List<string> allLiveRelDirs = new List<string>();
            HashSet<string> ownedLiveAncestorDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            WalkExistingInstallForUpgrade(
                installDir,
                string.Empty,
                activeStageDirName,
                priorOwnedSet,
                ownedPresentRelFiles,
                unownedPresentRelFiles,
                allLiveRelDirs,
                ownedLiveAncestorDirs);

            ownedPresentRelFiles.Sort(StringComparer.OrdinalIgnoreCase);
            string[] preExistingNames = ownedPresentRelFiles.ToArray();

            HashSet<string> preExistingValidatedSet;
            string preErr;
            if (!TryValidateUniquePayloadPaths(preExistingNames, true, out preExistingValidatedSet, out preErr)) {
                throw new InvalidOperationException(
                    "Existing installation owned files failed validation: " + preErr);
            }
            if (preExistingNames.Length == 0 ||
                !preExistingValidatedSet.Contains(JoyExeRelativePath) ||
                !preExistingValidatedSet.Contains(JoyAppPackageJsonRelativePath) ||
                !preExistingValidatedSet.Contains(normalizedMainRel)) {
                throw new InvalidOperationException(
                    "Existing installation lacks verified positive JOY installation evidence in owned files: " + installDir);
            }

            HashSet<string> incomingFiles = new HashSet<string>(stageEntries, StringComparer.OrdinalIgnoreCase);
            HashSet<string> incomingDirPrefixes = CollectStrictAncestorDirectories(stageEntries);

            for (int i = 0; i < unownedPresentRelFiles.Count; i++) {
                string unownedRel = unownedPresentRelFiles[i];
                if (incomingFiles.Contains(unownedRel) || incomingDirPrefixes.Contains(unownedRel)) {
                    throw new InvalidOperationException(
                        "Refusing to overwrite unowned file in installation directory: " + unownedRel);
                }
                string[] segs = unownedRel.Split('/');
                if (segs.Length > 1) {
                    string anc = segs[0];
                    if (incomingFiles.Contains(anc)) {
                        throw new InvalidOperationException(
                            "Refusing to overwrite unowned file '" + unownedRel + "' with incoming file '" + anc + "'.");
                    }
                    for (int s = 1; s < segs.Length - 1; s++) {
                        anc = anc + "/" + segs[s];
                        if (incomingFiles.Contains(anc)) {
                            throw new InvalidOperationException(
                                "Refusing to overwrite unowned file '" + unownedRel + "' with incoming file '" + anc + "'.");
                        }
                    }
                }
            }

            for (int i = 0; i < allLiveRelDirs.Count; i++) {
                string liveDirRel = allLiveRelDirs[i];
                if (!ownedLiveAncestorDirs.Contains(liveDirRel)) {
                    if (incomingFiles.Contains(liveDirRel)) {
                        throw new InvalidOperationException(
                            "Refusing to overwrite unowned directory in installation directory: " + liveDirRel);
                    }
                    string[] segs = liveDirRel.Split('/');
                    if (segs.Length > 1) {
                        string anc = segs[0];
                        if (incomingFiles.Contains(anc)) {
                            throw new InvalidOperationException(
                                "Refusing to overwrite unowned directory '" + liveDirRel + "' with incoming file '" + anc + "'.");
                        }
                        for (int s = 1; s < segs.Length - 1; s++) {
                            anc = anc + "/" + segs[s];
                            if (incomingFiles.Contains(anc)) {
                                throw new InvalidOperationException(
                                    "Refusing to overwrite unowned directory '" + liveDirRel + "' with incoming file '" + anc + "'.");
                            }
                        }
                    }
                }
            }

            Dictionary<string, string> replaceMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < preExistingNames.Length; i++) {
                string p = preExistingNames[i];
                if (!replaceMap.ContainsKey(p)) replaceMap[p] = p;
            }
            for (int i = 0; i < stageEntries.Length; i++) {
                string s = stageEntries[i];
                replaceMap[s] = s;
            }
            List<string> replaceList = new List<string>(replaceMap.Values);
            replaceList.Sort(StringComparer.OrdinalIgnoreCase);

            ComputedUpgradeSwapPlan plan = new ComputedUpgradeSwapPlan();
            plan.StageEntries = stageEntries;
            plan.PreExistingNames = preExistingNames;
            plan.ReplaceNames = replaceList.ToArray();
            return plan;
        }

        private static void WalkExistingInstallForUpgrade(
            string currentDir,
            string relativePrefix,
            string activeStageDirName,
            HashSet<string> priorOwnedSet,
            List<string> ownedPresentRelFiles,
            List<string> unownedPresentRelFiles,
            List<string> allLiveRelDirs,
            HashSet<string> ownedLiveAncestorDirs)
        {
            string[] entries = Directory.GetFileSystemEntries(currentDir);
            Array.Sort(entries, StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < entries.Length; i++) {
                string full = entries[i];
                string entryName = Path.GetFileName(full);
                FileAttributes attrs;
                if (!TryGetAttributes(full, out attrs) || (attrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Symlink or junction (reparse point) forbidden in installation directory: " + full);
                }
                bool isDir = (attrs & FileAttributes.Directory) != 0;

                if (string.IsNullOrEmpty(relativePrefix)) {
                    if (string.Equals(entryName, LockFileName, StringComparison.OrdinalIgnoreCase)) {
                        if (isDir) {
                            throw new InvalidOperationException(
                                "Refusing upgrade with directory lock entry: " + full);
                        }
                        continue;
                    }
                    if (!string.IsNullOrEmpty(activeStageDirName) &&
                        string.Equals(entryName, activeStageDirName, StringComparison.OrdinalIgnoreCase)) {
                        if (!isDir) {
                            throw new InvalidOperationException(
                                "Refusing upgrade with non-directory active stage entry: " + full);
                        }
                        continue;
                    }
                    if (entryName.StartsWith(BackupDirPrefix, StringComparison.OrdinalIgnoreCase) &&
                        entryName.Length > BackupDirPrefix.Length) {
                        if (!isDir) {
                            throw new InvalidOperationException(
                                "Refusing upgrade with unsafe non-directory backup entry: " + full);
                        }
                        continue;
                    }
                    if (IsJournalTempFileName(entryName)) {
                        if (isDir) {
                            throw new InvalidOperationException(
                                "Refusing upgrade with directory at journal temp path: " + full);
                        }
                        continue;
                    }
                    if (IsReservedUpgradeControlName(entryName)) {
                        throw new InvalidOperationException(
                            "Refusing upgrade with unexpected control entry '" + entryName + "' in " + currentDir);
                    }
                }

                if (!IsSafeSegment(entryName)) {
                    throw new InvalidOperationException(
                        "Refusing upgrade due to unsafe entry segment '" + entryName + "' at: " + full);
                }

                string rel = string.IsNullOrEmpty(relativePrefix) ? entryName : (relativePrefix + "/" + entryName);
                if (isDir) {
                    allLiveRelDirs.Add(rel);
                    WalkExistingInstallForUpgrade(
                        full,
                        rel,
                        activeStageDirName,
                        priorOwnedSet,
                        ownedPresentRelFiles,
                        unownedPresentRelFiles,
                        allLiveRelDirs,
                        ownedLiveAncestorDirs);
                } else {
                    if (priorOwnedSet.Contains(rel)) {
                        ownedPresentRelFiles.Add(rel);
                        string[] segs = rel.Split('/');
                        if (segs.Length > 1) {
                            string anc = segs[0];
                            ownedLiveAncestorDirs.Add(anc);
                            for (int s = 1; s < segs.Length - 1; s++) {
                                anc = anc + "/" + segs[s];
                                ownedLiveAncestorDirs.Add(anc);
                            }
                        }
                    } else {
                        unownedPresentRelFiles.Add(rel);
                    }
                }
            }
        }

        private static List<string> ParseInventoryRelativeFilePathsOrNull(
            string installDir,
            string manifestFileName)
        {
            string manifestPath = Path.Combine(installDir, manifestFileName);
            FileAttributes attrs;
            if (!TryGetAttributes(manifestPath, out attrs)) {
                return null;
            }
            if ((attrs & FileAttributes.Directory) != 0 ||
                (attrs & FileAttributes.ReparsePoint) != 0) {
                throw new InvalidOperationException(
                    "Refusing operation because " + manifestFileName + " is a directory or reparse point: " + manifestPath);
            }
            FileInfo fi = new FileInfo(manifestPath);
            if (!fi.Exists || fi.Length <= 0 || fi.Length > MaxManifestJsonBytes) {
                throw new InvalidOperationException(
                    "Refusing operation because " + manifestFileName + " is empty or oversized: " + manifestPath);
            }
            string jsonText;
            try {
                jsonText = File.ReadAllText(manifestPath, new UTF8Encoding(false, true));
            } catch (Exception ex) {
                throw new InvalidOperationException(
                    "Refusing operation because " + manifestFileName + " could not be read: " + ex.Message);
            }
            List<string> parsedPaths;
            if (!TryParseInventoryFilesPathList(jsonText, out parsedPaths) ||
                parsedPaths == null ||
                parsedPaths.Count == 0) {
                throw new InvalidOperationException(
                    "Refusing operation because " + manifestFileName + " is malformed or contains no valid files list: " + manifestPath);
            }
            List<string> validated = new List<string>(parsedPaths.Count);
            for (int i = 0; i < parsedPaths.Count; i++) {
                string reason;
                if (!IsValidSafeRelativePayloadPath(parsedPaths[i], out reason)) {
                    throw new InvalidOperationException(
                        "Refusing operation due to invalid path '" + (parsedPaths[i] ?? "<null>") + "' in " + manifestFileName + ": " + reason);
                }
                validated.Add(parsedPaths[i]);
            }
            return validated;
        }

        private static bool TryParseInventoryFilesPathList(string jsonText, out List<string> paths) {
            paths = null;
            if (string.IsNullOrWhiteSpace(jsonText)) return false;
            try {
                int pos = 0;
                if (jsonText.Length > 0 && jsonText[0] == '\uFEFF') pos = 1;
                SkipWhitespace(jsonText, ref pos);
                if (pos >= jsonText.Length || jsonText[pos] != '{') return false;
                pos++;

                HashSet<string> seenRootKeys = new HashSet<string>(StringComparer.Ordinal);
                List<string> parsedFiles = null;
                bool sawFiles = false;
                SkipWhitespace(jsonText, ref pos);
                if (pos < jsonText.Length && jsonText[pos] == '}') return false;

                while (true) {
                    SkipWhitespace(jsonText, ref pos);
                    string key = ParseJsonString(jsonText, ref pos);
                    if (!seenRootKeys.Add(key)) return false;
                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length || jsonText[pos] != ':') return false;
                    pos++;
                    SkipWhitespace(jsonText, ref pos);

                    if (string.Equals(key, "files", StringComparison.Ordinal)) {
                        sawFiles = true;
                        if (pos >= jsonText.Length || jsonText[pos] != '[') return false;
                        pos++;
                        parsedFiles = new List<string>();
                        SkipWhitespace(jsonText, ref pos);
                        if (pos < jsonText.Length && jsonText[pos] == ']') {
                            pos++;
                        } else {
                            while (true) {
                                SkipWhitespace(jsonText, ref pos);
                                if (pos >= jsonText.Length || jsonText[pos] != '{') return false;
                                pos++;
                                HashSet<string> seenItemKeys = new HashSet<string>(StringComparer.Ordinal);
                                string itemPath = null;
                                bool sawItemPath = false;
                                SkipWhitespace(jsonText, ref pos);
                                if (pos < jsonText.Length && jsonText[pos] == '}') return false;
                                while (true) {
                                    SkipWhitespace(jsonText, ref pos);
                                    string prop = ParseJsonString(jsonText, ref pos);
                                    if (!seenItemKeys.Add(prop)) return false;
                                    SkipWhitespace(jsonText, ref pos);
                                    if (pos >= jsonText.Length || jsonText[pos] != ':') return false;
                                    pos++;
                                    SkipWhitespace(jsonText, ref pos);
                                    if (string.Equals(prop, "path", StringComparison.Ordinal)) {
                                        sawItemPath = true;
                                        itemPath = ParseJsonString(jsonText, ref pos);
                                    } else {
                                        SkipJsonValue(jsonText, ref pos);
                                    }
                                    SkipWhitespace(jsonText, ref pos);
                                    if (pos >= jsonText.Length) return false;
                                    if (jsonText[pos] == '}') {
                                        pos++;
                                        break;
                                    }
                                    if (jsonText[pos] != ',') return false;
                                    pos++;
                                }
                                if (!sawItemPath || string.IsNullOrEmpty(itemPath)) return false;
                                parsedFiles.Add(itemPath);
                                SkipWhitespace(jsonText, ref pos);
                                if (pos >= jsonText.Length) return false;
                                if (jsonText[pos] == ']') {
                                    pos++;
                                    break;
                                }
                                if (jsonText[pos] != ',') return false;
                                pos++;
                            }
                        }
                    } else {
                        SkipJsonValue(jsonText, ref pos);
                    }

                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length) return false;
                    if (jsonText[pos] == '}') {
                        pos++;
                        break;
                    }
                    if (jsonText[pos] != ',') return false;
                    pos++;
                }

                SkipWhitespace(jsonText, ref pos);
                if (pos != jsonText.Length || !sawFiles || parsedFiles == null || parsedFiles.Count == 0) {
                    return false;
                }
                paths = parsedFiles;
                return true;
            } catch {
                paths = null;
                return false;
            }
        }

        private static bool TryCollectManifestAllowedEntries(
            string manifestPath,
            string[] requiredFiles,
            out HashSet<string> allowedRelFiles,
            out HashSet<string> allowedTopNames,
            out string errorReason)
        {
            allowedRelFiles = null;
            allowedTopNames = null;
            errorReason = null;
            List<HostCapabilityFileEntry> manifestFiles;
            try {
                string manifestText = File.ReadAllText(manifestPath, Encoding.UTF8);
                if (!TryParseHostCapabilitiesFiles(manifestText, out manifestFiles) ||
                    manifestFiles == null ||
                    manifestFiles.Count == 0) {
                    errorReason = "host-capabilities.json is malformed or lists no files";
                    return false;
                }
            } catch (Exception ex) {
                errorReason = ex.Message;
                return false;
            }

            Dictionary<string, HostCapabilityFileEntry> byRelPath =
                new Dictionary<string, HostCapabilityFileEntry>(StringComparer.OrdinalIgnoreCase);
            HashSet<string> relSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            HashSet<string> topSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            relSet.Add(HostCapabilitiesFileName);
            topSet.Add(HostCapabilitiesFileName);

            for (int i = 0; i < manifestFiles.Count; i++) {
                HostCapabilityFileEntry entry = manifestFiles[i];
                string relPath = entry.Path;
                if (string.IsNullOrEmpty(relPath) ||
                    string.Equals(relPath, HostCapabilitiesFileName, StringComparison.OrdinalIgnoreCase) ||
                    relPath.IndexOf('\\') >= 0 ||
                    relPath.IndexOf(':') >= 0 ||
                    relPath[0] == '/' ||
                    relPath[relPath.Length - 1] == '/' ||
                    entry.Bytes < 0 ||
                    !IsLowerHex(entry.Sha256, 64)) {
                    errorReason = "invalid file specification for '" + (relPath ?? "<null>") + "'";
                    return false;
                }
                string[] segments = relPath.Split('/');
                if (segments.Length == 0) {
                    errorReason = "empty path in host-capabilities.json";
                    return false;
                }
                for (int s = 0; s < segments.Length; s++) {
                    if (!IsSafeSegment(segments[s])) {
                        errorReason = "unsafe segment '" + segments[s] + "' in host-capabilities.json";
                    }
                    if (errorReason != null) return false;
                }
                if (IsReservedUpgradeControlName(segments[0])) {
                    errorReason = "reserved control segment '" + segments[0] + "' in host-capabilities.json";
                    return false;
                }
                if (byRelPath.ContainsKey(relPath)) {
                    errorReason = "duplicate path '" + relPath + "' in host-capabilities.json";
                    return false;
                }
                byRelPath[relPath] = entry;
                relSet.Add(relPath);
                topSet.Add(segments[0]);
            }

            if (requiredFiles != null) {
                for (int i = 0; i < requiredFiles.Length; i++) {
                    string reqRel = requiredFiles[i];
                    if (string.Equals(reqRel, HostCapabilitiesFileName, StringComparison.OrdinalIgnoreCase)) {
                        continue;
                    }
                    HostCapabilityFileEntry found;
                    if (!byRelPath.TryGetValue(reqRel, out found) || found.Bytes <= 0) {
                        errorReason = "required runtime file '" + reqRel + "' is missing from host-capabilities.json";
                        return false;
                    }
                }
            }

            allowedRelFiles = relSet;
            allowedTopNames = topSet;
            return true;
        }

        public static bool IsValidSafeRelativePayloadPath(string relPath, out string invalidReason) {
            invalidReason = null;
            if (string.IsNullOrEmpty(relPath)) {
                invalidReason = "path is empty";
                return false;
            }
            if (relPath[0] == '/' ||
                relPath[relPath.Length - 1] == '/' ||
                relPath.IndexOf('\\') >= 0 ||
                relPath.IndexOf(':') >= 0) {
                invalidReason = "path is not a '/'-normalized relative path";
                return false;
            }
            string[] segments = relPath.Split('/');
            if (segments.Length == 0) {
                invalidReason = "path has no segments";
                return false;
            }
            for (int i = 0; i < segments.Length; i++) {
                if (!IsSafeSegment(segments[i])) {
                    invalidReason = "unsafe segment '" + segments[i] + "'";
                    return false;
                }
                if (string.Equals(segments[i], StageFingerprintsFileName, StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(segments[i], StageMovedDirName, StringComparison.OrdinalIgnoreCase)) {
                    invalidReason = "reserved witness segment '" + segments[i] + "'";
                    return false;
                }
            }
            if (IsReservedUpgradeControlName(segments[0])) {
                invalidReason = "reserved control root segment '" + segments[0] + "'";
                return false;
            }
            return true;
        }

        public static bool TryValidateUniquePayloadPaths(
            string[] names,
            bool requirePrefixDisjoint,
            out HashSet<string> uniqueSet,
            out string invalidReason)
        {
            uniqueSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            invalidReason = null;
            if (names == null) {
                invalidReason = "entry array is missing";
                return false;
            }
            HashSet<string> seenAncestors = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < names.Length; i++) {
                string item = names[i];
                string segReason;
                if (!IsValidSafeRelativePayloadPath(item, out segReason)) {
                    invalidReason = "invalid or reserved payload entry name '" + (item ?? "<null>") + "' (" + segReason + ")";
                    return false;
                }
                if (!uniqueSet.Add(item)) {
                    invalidReason = "duplicate payload entry name '" + item + "'";
                    return false;
                }
                if (requirePrefixDisjoint) {
                    if (seenAncestors.Contains(item)) {
                        invalidReason = "prefix collision on payload entry '" + item + "'";
                        return false;
                    }
                    string[] segments = item.Split('/');
                    if (segments.Length > 1) {
                        string anc = segments[0];
                        if (uniqueSet.Contains(anc)) {
                            invalidReason = "prefix collision between '" + anc + "' and '" + item + "'";
                            return false;
                        }
                        seenAncestors.Add(anc);
                        for (int s = 1; s < segments.Length - 1; s++) {
                            anc = anc + "/" + segments[s];
                            if (uniqueSet.Contains(anc)) {
                                invalidReason = "prefix collision between '" + anc + "' and '" + item + "'";
                                return false;
                            }
                            seenAncestors.Add(anc);
                        }
                    }
                }
            }
            return true;
        }

        private static HashSet<string> CollectStrictAncestorDirectories(string[] relativePaths) {
            HashSet<string> ancestors = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (relativePaths == null) return ancestors;
            for (int i = 0; i < relativePaths.Length; i++) {
                string rel = relativePaths[i];
                if (string.IsNullOrEmpty(rel)) continue;
                string[] segments = rel.Split('/');
                if (segments.Length > 1) {
                    string prefix = segments[0];
                    ancestors.Add(prefix);
                    for (int s = 1; s < segments.Length - 1; s++) {
                        prefix = prefix + "/" + segments[s];
                        ancestors.Add(prefix);
                    }
                }
            }
            return ancestors;
        }

        public static bool TryGetSafeRelativeEntryPresence(
            string rootDir,
            string relativePath,
            out bool exists,
            out bool isDirectory)
        {
            exists = false;
            isDirectory = false;
            if (string.IsNullOrEmpty(rootDir)) return false;
            FileAttributes rootAttrs;
            if (!TryGetAttributes(rootDir, out rootAttrs)) {
                return true;
            }
            if ((rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0) {
                return false;
            }
            string reason;
            if (!IsValidSafeRelativePayloadPath(relativePath, out reason)) {
                return false;
            }
            string[] segments = relativePath.Split('/');
            string cursor = rootDir;
            for (int i = 0; i < segments.Length - 1; i++) {
                cursor = Path.Combine(cursor, segments[i]);
                FileAttributes dirAttrs;
                if (!TryGetAttributes(cursor, out dirAttrs)) {
                    return true;
                }
                if ((dirAttrs & FileAttributes.ReparsePoint) != 0 ||
                    (dirAttrs & FileAttributes.Directory) == 0) {
                    return false;
                }
            }
            string leafPath = Path.Combine(cursor, segments[segments.Length - 1]);
            return TryGetNonReparseEntryPresence(leafPath, out exists, out isDirectory);
        }

        private static string CheckNoReparseRecursiveOrError(string dirPath, string contextLabel) {
            foreach (string child in Directory.GetFileSystemEntries(dirPath)) {
                FileAttributes attrs;
                if (!TryGetAttributes(child, out attrs) || (attrs & FileAttributes.ReparsePoint) != 0) {
                    return contextLabel + " contains reparse entry: " + child;
                }
                if ((attrs & FileAttributes.Directory) != 0) {
                    string nestedErr = CheckNoReparseRecursiveOrError(child, contextLabel);
                    if (nestedErr != null) return nestedErr;
                }
            }
            return null;
        }

        private static string ValidateMovedWitnessTreeOrError(
            string movedDir,
            string relativePrefix,
            HashSet<string> stageSet,
            HashSet<string> stageAncestorDirs)
        {
            foreach (string child in Directory.GetFileSystemEntries(movedDir)) {
                FileAttributes attrs;
                if (!TryGetAttributes(child, out attrs) || (attrs & FileAttributes.ReparsePoint) != 0) {
                    return ".joy-moved contains reparse entry";
                }
                string name = Path.GetFileName(child);
                string rel = string.IsNullOrEmpty(relativePrefix) ? name : (relativePrefix + "/" + name);
                bool isDir = (attrs & FileAttributes.Directory) != 0;
                if (isDir) {
                    if (!stageAncestorDirs.Contains(rel)) {
                        return ".joy-moved contains untracked directory '" + rel + "'";
                    }
                    string subErr = ValidateMovedWitnessTreeOrError(child, rel, stageSet, stageAncestorDirs);
                    if (subErr != null) return subErr;
                } else {
                    if (!stageSet.Contains(rel)) {
                        return ".joy-moved contains untracked marker '" + rel + "'";
                    }
                }
            }
            return null;
        }

        private static string ValidateStageTreeClosureOrError(
            string stagePath,
            HashSet<string> stageSet,
            HashSet<string> stageAncestorDirs)
        {
            return ValidateStageTreeRecursiveOrError(stagePath, string.Empty, stageSet, stageAncestorDirs);
        }

        private static string ValidateStageTreeRecursiveOrError(
            string currentDir,
            string relativePrefix,
            HashSet<string> stageSet,
            HashSet<string> stageAncestorDirs)
        {
            foreach (string child in Directory.GetFileSystemEntries(currentDir)) {
                FileAttributes attrs;
                if (!TryGetAttributes(child, out attrs) || (attrs & FileAttributes.ReparsePoint) != 0) {
                    return "stageDir contains reparse entry";
                }
                bool isDir = (attrs & FileAttributes.Directory) != 0;
                string name = Path.GetFileName(child);
                if (string.IsNullOrEmpty(relativePrefix)) {
                    if (string.Equals(name, StageFingerprintsFileName, StringComparison.OrdinalIgnoreCase)) {
                        if (isDir) return ".joy-stage-fingerprints.json cannot be a directory";
                        continue;
                    }
                    if (string.Equals(name, StageMovedDirName, StringComparison.OrdinalIgnoreCase)) {
                        if (!isDir) return ".joy-moved must be a directory";
                        string movedErr = ValidateMovedWitnessTreeOrError(child, string.Empty, stageSet, stageAncestorDirs);
                        if (movedErr != null) return movedErr;
                        continue;
                    }
                }
                string rel = string.IsNullOrEmpty(relativePrefix) ? name : (relativePrefix + "/" + name);
                if (stageSet.Contains(rel)) {
                    if (isDir) {
                        string repErr = CheckNoReparseRecursiveOrError(child, "stageDir");
                        if (repErr != null) return repErr;
                    }
                } else if (isDir && stageAncestorDirs.Contains(rel)) {
                    string subErr = ValidateStageTreeRecursiveOrError(child, rel, stageSet, stageAncestorDirs);
                    if (subErr != null) return subErr;
                } else {
                    return "stageDir contains unverified entry '" + rel + "' not in stageEntries";
                }
            }
            return null;
        }

        public static string ValidateBackupTreeClosureOrError(
            string backupPath,
            string[] preExistingNames,
            bool isFresh)
        {
            FileAttributes bakAttrs;
            if (!TryGetAttributes(backupPath, out bakAttrs)) {
                return null;
            }
            if ((bakAttrs & FileAttributes.Directory) == 0 ||
                (bakAttrs & FileAttributes.ReparsePoint) != 0) {
                return "backupDir is not a regular non-reparse directory";
            }
            if (isFresh) {
                if (Directory.GetFileSystemEntries(backupPath).Length != 0) {
                    return "fresh journal cannot have non-empty backupDir";
                }
                return null;
            }
            HashSet<string> preExistingSet = new HashSet<string>(
                preExistingNames ?? new string[0],
                StringComparer.OrdinalIgnoreCase);
            HashSet<string> preExistingAncestors = CollectStrictAncestorDirectories(preExistingNames);
            return ValidateBackupTreeRecursiveOrError(backupPath, string.Empty, preExistingSet, preExistingAncestors);
        }

        private static string ValidateBackupTreeRecursiveOrError(
            string currentDir,
            string relativePrefix,
            HashSet<string> preExistingSet,
            HashSet<string> preExistingAncestors)
        {
            foreach (string child in Directory.GetFileSystemEntries(currentDir)) {
                FileAttributes attrs;
                if (!TryGetAttributes(child, out attrs) || (attrs & FileAttributes.ReparsePoint) != 0) {
                    return "backupDir contains unsafe reparse entry";
                }
                bool isDir = (attrs & FileAttributes.Directory) != 0;
                string name = Path.GetFileName(child);
                string rel = string.IsNullOrEmpty(relativePrefix) ? name : (relativePrefix + "/" + name);
                if (preExistingSet.Contains(rel)) {
                    if (isDir) {
                        string repErr = CheckNoReparseRecursiveOrError(child, "backupDir");
                        if (repErr != null) return repErr;
                    }
                } else if (isDir && preExistingAncestors.Contains(rel)) {
                    string subErr = ValidateBackupTreeRecursiveOrError(child, rel, preExistingSet, preExistingAncestors);
                    if (subErr != null) return subErr;
                } else {
                    return "backupDir contains untracked entry '" + rel + "'";
                }
            }
            return null;
        }

        public static string ValidateStageCommittedTreeOrError(string stagePath, string[] stageEntries) {
            FileAttributes stgAttrs;
            if (!TryGetAttributes(stagePath, out stgAttrs)) {
                return null;
            }
            if ((stgAttrs & FileAttributes.Directory) == 0 ||
                (stgAttrs & FileAttributes.ReparsePoint) != 0) {
                return "stageDir is not a regular non-reparse directory";
            }
            HashSet<string> stageSet = new HashSet<string>(
                stageEntries ?? new string[0],
                StringComparer.OrdinalIgnoreCase);
            HashSet<string> stageAncestorDirs = CollectStrictAncestorDirectories(stageEntries);
            return ValidateStageTreeClosureOrError(stagePath, stageSet, stageAncestorDirs);
        }

        public static string ValidateFreshSwappingInstallTreeOrError(
            string installDir,
            ParsedUpgradeJournal parsed)
        {
            HashSet<string> stageSet = new HashSet<string>(
                parsed.StageEntries ?? new string[0],
                StringComparer.OrdinalIgnoreCase);
            HashSet<string> stageAncestorDirs = CollectStrictAncestorDirectories(parsed.StageEntries);
            return ValidateFreshSwappingInstallRecursiveOrError(
                installDir,
                string.Empty,
                parsed.StageDir,
                parsed.BackupDir,
                stageSet,
                stageAncestorDirs);
        }

        private static string ValidateFreshSwappingInstallRecursiveOrError(
            string currentDir,
            string relativePrefix,
            string stageDirName,
            string backupDirName,
            HashSet<string> stageSet,
            HashSet<string> stageAncestorDirs)
        {
            foreach (string entryPath in Directory.GetFileSystemEntries(currentDir)) {
                bool exists;
                bool isDir;
                if (!TryGetNonReparseEntryPresence(entryPath, out exists, out isDir)) {
                    return "reparse entry present in fresh swapping directory";
                }
                if (!exists) continue;
                string name = Path.GetFileName(entryPath);
                if (string.IsNullOrEmpty(relativePrefix)) {
                    if (string.Equals(name, LockFileName, StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(name, JournalFileName, StringComparison.OrdinalIgnoreCase) ||
                        IsJournalTempFileName(name)) {
                        if (isDir) return "control file is a directory";
                        continue;
                    }
                    if (string.Equals(name, stageDirName, StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(name, backupDirName, StringComparison.OrdinalIgnoreCase)) {
                        if (!isDir) return "stage/backup entry is not a directory";
                        continue;
                    }
                    if (IsReservedUpgradeControlName(name)) {
                        return "unexpected control entry '" + name + "' present alongside fresh swapping journal";
                    }
                }
                string rel = string.IsNullOrEmpty(relativePrefix) ? name : (relativePrefix + "/" + name);
                if (stageSet.Contains(rel)) {
                    if (isDir) {
                        string repErr = CheckNoReparseRecursiveOrError(entryPath, "fresh swapping directory");
                        if (repErr != null) return repErr;
                    }
                } else if (isDir && stageAncestorDirs.Contains(rel)) {
                    string subErr = ValidateFreshSwappingInstallRecursiveOrError(
                        entryPath,
                        rel,
                        stageDirName,
                        backupDirName,
                        stageSet,
                        stageAncestorDirs);
                    if (subErr != null) return subErr;
                } else {
                    return "unrelated entry '" + rel + "' present alongside fresh swapping journal";
                }
            }
            return null;
        }

        private static bool IsReservedUpgradeControlName(string entryName) {
            if (string.IsNullOrEmpty(entryName)) return false;
            return string.Equals(entryName, StageFingerprintsFileName, StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(entryName, StageMovedDirName, StringComparison.OrdinalIgnoreCase) ||
                   entryName.StartsWith(".joy-upgrade", StringComparison.OrdinalIgnoreCase) ||
                   entryName.StartsWith(".joy-uninstall", StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsJournalTempFileName(string entryName) {
            if (string.IsNullOrEmpty(entryName) ||
                !entryName.StartsWith(JournalTempPrefix, StringComparison.OrdinalIgnoreCase)) {
                return false;
            }
            return IsLowerHex(entryName.Substring(JournalTempPrefix.Length).ToLowerInvariant(), 32);
        }

        private static bool IsTokenPrefixedDirName(string entryName, string prefix) {
            if (string.IsNullOrEmpty(entryName) ||
                !entryName.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) {
                return false;
            }
            return IsLowerHex(entryName.Substring(prefix.Length).ToLowerInvariant(), 32);
        }

        private static bool TryGetNonReparseEntryPresence(
            string targetPath,
            out bool exists,
            out bool isDirectory)
        {
            exists = false;
            isDirectory = false;
            FileAttributes attrs;
            if (!TryGetAttributes(targetPath, out attrs)) {
                return true;
            }
            if ((attrs & FileAttributes.ReparsePoint) != 0) {
                return false;
            }
            exists = true;
            isDirectory = (attrs & FileAttributes.Directory) != 0;
            return true;
        }

        private static string GetFirstRelativeSegment(string relativePath) {
            int idx = relativePath.IndexOfAny(new char[] { '/', '\\' });
            return idx >= 0 ? relativePath.Substring(0, idx) : relativePath;
        }

        public static bool IsRegularNonReparseRelativeFile(
            string rootDir,
            string relativePath,
            bool requireNonEmpty)
        {
            FileAttributes rootAttrs;
            if (!TryGetAttributes(rootDir, out rootAttrs)) return false;
            if ((rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0) {
                return false;
            }
            string[] segments = relativePath.Split(
                new char[] { '/', '\\' },
                StringSplitOptions.RemoveEmptyEntries);
            if (segments.Length == 0) return false;
            string cursor = rootDir;
            for (int i = 0; i < segments.Length; i++) {
                if (!IsSafeSegment(segments[i])) return false;
                cursor = Path.Combine(cursor, segments[i]);
                FileAttributes attrs;
                if (!TryGetAttributes(cursor, out attrs)) return false;
                if ((attrs & FileAttributes.ReparsePoint) != 0) return false;
                if (i < segments.Length - 1) {
                    if ((attrs & FileAttributes.Directory) == 0) return false;
                } else {
                    if ((attrs & FileAttributes.Directory) != 0) return false;
                    if (requireNonEmpty) {
                        FileInfo fi = new FileInfo(cursor);
                        if (!fi.Exists || fi.Length <= 0) return false;
                    }
                }
            }
            return true;
        }

        private static bool IsValidSemver(string version) {
            if (string.IsNullOrEmpty(version)) return false;
            int dashIdx = version.IndexOf('-');
            string corePart = dashIdx >= 0 ? version.Substring(0, dashIdx) : version;
            string[] coreSegments = corePart.Split('.');
            if (coreSegments.Length != 3) return false;
            for (int s = 0; s < 3; s++) {
                string part = coreSegments[s];
                if (part.Length == 0) return false;
                for (int i = 0; i < part.Length; i++) {
                    char c = part[i];
                    if (c < '0' || c > '9') return false;
                }
            }
            if (dashIdx >= 0) {
                string prePart = version.Substring(dashIdx + 1);
                if (prePart.Length == 0) return false;
                for (int i = 0; i < prePart.Length; i++) {
                    char c = prePart[i];
                    bool ok = (c >= 'A' && c <= 'Z') ||
                              (c >= 'a' && c <= 'z') ||
                              (c >= '0' && c <= '9') ||
                              c == '.' ||
                              c == '-';
                    if (!ok) return false;
                }
            }
            return true;
        }

        private static bool TryNormalizePackageMainEntry(
            string rawMain,
            out string normalizedAppRelativePath)
        {
            normalizedAppRelativePath = null;
            if (string.IsNullOrWhiteSpace(rawMain)) return false;
            if (rawMain.IndexOf(':') >= 0 ||
                rawMain.IndexOf('\\') >= 0 ||
                rawMain[0] == '/' ||
                rawMain[rawMain.Length - 1] == '/') {
                return false;
            }
            for (int i = 0; i < rawMain.Length; i++) {
                if (rawMain[i] < 0x20) return false;
            }
            string trimmed = rawMain.StartsWith("./", StringComparison.Ordinal)
                ? rawMain.Substring(2)
                : rawMain;
            if (string.IsNullOrEmpty(trimmed) || trimmed[0] == '/') return false;
            string[] segments = trimmed.Split('/');
            if (segments.Length == 0) return false;
            for (int s = 0; s < segments.Length; s++) {
                if (!IsSafeSegment(segments[s])) return false;
            }
            normalizedAppRelativePath = string.Join("/", segments);
            return true;
        }

        private static bool TryParsePackageIdentity(
            string jsonText,
            out string packageName,
            out string packageVersion,
            out string packageMain)
        {
            packageName = null;
            packageVersion = null;
            packageMain = null;
            if (string.IsNullOrWhiteSpace(jsonText)) return false;
            try {
                int pos = 0;
                if (jsonText.Length > 0 && jsonText[0] == '\uFEFF') pos = 1;
                SkipWhitespace(jsonText, ref pos);
                if (pos >= jsonText.Length || jsonText[pos] != '{') return false;
                pos++;

                HashSet<string> seenKeys = new HashSet<string>(StringComparer.Ordinal);
                bool sawName = false;
                bool sawVersion = false;
                bool sawMain = false;
                string parsedName = null;
                string parsedVersion = null;
                string parsedMain = null;

                SkipWhitespace(jsonText, ref pos);
                if (pos < jsonText.Length && jsonText[pos] == '}') return false;

                while (true) {
                    SkipWhitespace(jsonText, ref pos);
                    string key = ParseJsonString(jsonText, ref pos);
                    if (!seenKeys.Add(key)) return false;
                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length || jsonText[pos] != ':') return false;
                    pos++;
                    SkipWhitespace(jsonText, ref pos);

                    if (string.Equals(key, "name", StringComparison.Ordinal)) {
                        sawName = true;
                        parsedName = ParseJsonString(jsonText, ref pos);
                    } else if (string.Equals(key, "version", StringComparison.Ordinal)) {
                        sawVersion = true;
                        parsedVersion = ParseJsonString(jsonText, ref pos);
                    } else if (string.Equals(key, "main", StringComparison.Ordinal)) {
                        sawMain = true;
                        parsedMain = ParseJsonString(jsonText, ref pos);
                    } else {
                        SkipJsonValue(jsonText, ref pos);
                    }

                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length) return false;
                    if (jsonText[pos] == '}') {
                        pos++;
                        break;
                    }
                    if (jsonText[pos] != ',') return false;
                    pos++;
                }

                SkipWhitespace(jsonText, ref pos);
                if (pos != jsonText.Length || !sawName || !sawVersion || !sawMain) return false;
                packageName = parsedName;
                packageVersion = parsedVersion;
                packageMain = parsedMain;
                return true;
            } catch {
                packageName = null;
                packageVersion = null;
                packageMain = null;
                return false;
            }
        }

        private static bool IsValidJoyAppPackageManifest(
            string rootDir,
            string relativePath,
            out string resolvedMainRelativePath)
        {
            resolvedMainRelativePath = null;
            if (!IsRegularNonReparseRelativeFile(rootDir, relativePath, true)) {
                return false;
            }
            try {
                string fullPath = Path.Combine(
                    rootDir,
                    relativePath.Replace('/', Path.DirectorySeparatorChar));
                FileInfo fi = new FileInfo(fullPath);
                if (!fi.Exists || fi.Length <= 0 || fi.Length > MaxPackageJsonBytes) {
                    return false;
                }
                byte[] rawBytes;
                using (FileStream fs = new FileStream(
                    fullPath,
                    FileMode.Open,
                    FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete))
                {
                    if (fs.Length <= 0 || fs.Length > MaxPackageJsonBytes) {
                        return false;
                    }
                    rawBytes = new byte[(int)fs.Length];
                    int offset = 0;
                    while (offset < rawBytes.Length) {
                        int read = fs.Read(rawBytes, offset, rawBytes.Length - offset);
                        if (read <= 0) break;
                        offset += read;
                    }
                    if (offset != rawBytes.Length) {
                        return false;
                    }
                }
                string jsonText = new UTF8Encoding(false, true).GetString(rawBytes);
                string pkgName;
                string pkgVersion;
                string pkgMain;
                if (!TryParsePackageIdentity(jsonText, out pkgName, out pkgVersion, out pkgMain)) {
                    return false;
                }
                bool validName =
                    string.Equals(pkgName, "@joy-media/desktop", StringComparison.Ordinal) ||
                    string.Equals(pkgName, "joy-media", StringComparison.Ordinal);
                if (!validName || !IsValidSemver(pkgVersion)) {
                    return false;
                }
                string normalizedMain;
                if (!TryNormalizePackageMainEntry(pkgMain, out normalizedMain)) {
                    return false;
                }
                string candidateRel = "resources/app/" + normalizedMain;
                if (!IsRegularNonReparseRelativeFile(rootDir, candidateRel, true)) {
                    return false;
                }
                resolvedMainRelativePath = candidateRel;
                return true;
            } catch {
                resolvedMainRelativePath = null;
                return false;
            }
        }

        private static bool IsAllowedByEntriesOrTopDir(HashSet<string> allowedSet, string relativePath) {
            if (allowedSet == null) return true;
            if (allowedSet.Contains(relativePath)) return true;
            string firstSeg = GetFirstRelativeSegment(relativePath);
            return !string.IsNullOrEmpty(firstSeg) && allowedSet.Contains(firstSeg);
        }

        private static bool TryReadValidatedPackageMainEntryOnly(
            string rootDir,
            string relativePath,
            out string candidateMainRel)
        {
            candidateMainRel = null;
            if (string.IsNullOrEmpty(rootDir) || !IsRegularNonReparseRelativeFile(rootDir, relativePath, true)) {
                return false;
            }
            try {
                string fullPath = Path.Combine(
                    rootDir,
                    relativePath.Replace('/', Path.DirectorySeparatorChar));
                FileInfo fi = new FileInfo(fullPath);
                if (!fi.Exists || fi.Length <= 0 || fi.Length > MaxPackageJsonBytes) {
                    return false;
                }
                byte[] rawBytes;
                using (FileStream fs = new FileStream(
                    fullPath,
                    FileMode.Open,
                    FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete))
                {
                    if (fs.Length <= 0 || fs.Length > MaxPackageJsonBytes) {
                        return false;
                    }
                    rawBytes = new byte[(int)fs.Length];
                    int offset = 0;
                    while (offset < rawBytes.Length) {
                        int read = fs.Read(rawBytes, offset, rawBytes.Length - offset);
                        if (read <= 0) break;
                        offset += read;
                    }
                    if (offset != rawBytes.Length) {
                        return false;
                    }
                }
                string jsonText = new UTF8Encoding(false, true).GetString(rawBytes);
                string pkgName;
                string pkgVersion;
                string pkgMain;
                if (!TryParsePackageIdentity(jsonText, out pkgName, out pkgVersion, out pkgMain)) {
                    return false;
                }
                bool validName =
                    string.Equals(pkgName, "@joy-media/desktop", StringComparison.Ordinal) ||
                    string.Equals(pkgName, "joy-media", StringComparison.Ordinal);
                if (!validName || !IsValidSemver(pkgVersion)) {
                    return false;
                }
                string normalizedMain;
                if (!TryNormalizePackageMainEntry(pkgMain, out normalizedMain)) {
                    return false;
                }
                candidateMainRel = "resources/app/" + normalizedMain;
                return true;
            } catch {
                candidateMainRel = null;
                return false;
            }
        }

        public static bool HasPositiveJoyInstallationEvidenceAcrossRoots(
            string preferredRoot,
            string fallbackRoot,
            string[] allowedEntries)
        {
            HashSet<string> allowedSet = null;
            if (allowedEntries != null) {
                allowedSet = new HashSet<string>(allowedEntries, StringComparer.OrdinalIgnoreCase);
            }

            if (!IsAllowedByEntriesOrTopDir(allowedSet, JoyExeRelativePath)) {
                return false;
            }
            bool exeInPreferred = !string.IsNullOrEmpty(preferredRoot) &&
                                  IsRegularNonReparseRelativeFile(preferredRoot, JoyExeRelativePath, true);
            bool exeInFallback = !exeInPreferred &&
                                 !string.IsNullOrEmpty(fallbackRoot) &&
                                 IsRegularNonReparseRelativeFile(fallbackRoot, JoyExeRelativePath, true);
            if (!exeInPreferred && !exeInFallback) {
                return false;
            }

            if (!IsAllowedByEntriesOrTopDir(allowedSet, JoyAppPackageJsonRelativePath)) {
                return false;
            }
            string candidateMainRel = null;
            if (!string.IsNullOrEmpty(preferredRoot) &&
                IsRegularNonReparseRelativeFile(preferredRoot, JoyAppPackageJsonRelativePath, true)) {
                if (!TryReadValidatedPackageMainEntryOnly(preferredRoot, JoyAppPackageJsonRelativePath, out candidateMainRel)) {
                    return false;
                }
            } else if (!string.IsNullOrEmpty(fallbackRoot) &&
                       IsRegularNonReparseRelativeFile(fallbackRoot, JoyAppPackageJsonRelativePath, true)) {
                if (!TryReadValidatedPackageMainEntryOnly(fallbackRoot, JoyAppPackageJsonRelativePath, out candidateMainRel)) {
                    return false;
                }
            } else {
                return false;
            }

            if (string.IsNullOrEmpty(candidateMainRel) || !IsAllowedByEntriesOrTopDir(allowedSet, candidateMainRel)) {
                return false;
            }
            bool mainInPreferred = !string.IsNullOrEmpty(preferredRoot) &&
                                   IsRegularNonReparseRelativeFile(preferredRoot, candidateMainRel, true);
            bool mainInFallback = !mainInPreferred &&
                                  !string.IsNullOrEmpty(fallbackRoot) &&
                                  IsRegularNonReparseRelativeFile(fallbackRoot, candidateMainRel, true);
            return mainInPreferred || mainInFallback;
        }

        public static bool HasPositiveJoyInstallationEvidence(string rootDir) {
            return HasPositiveJoyInstallationEvidenceAcrossRoots(rootDir, rootDir, null);
        }

        public static string ValidateInstallControlEntriesOrError(
            string installDir,
            string allowedActiveStageDirName,
            bool allowStaleTokenDirs,
            bool allowActiveJournalFile)
        {
            FileAttributes rootAttrs;
            if (!TryGetAttributes(installDir, out rootAttrs) ||
                (rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0) {
                return "Installation directory is missing or is a symlink/junction: " + installDir;
            }

            foreach (string childPath in Directory.GetFileSystemEntries(installDir)) {
                string childName = Path.GetFileName(childPath);
                if (!IsReservedUpgradeControlName(childName)) {
                    continue;
                }

                bool exists;
                bool isDir;
                if (!TryGetNonReparseEntryPresence(childPath, out exists, out isDir)) {
                    if (childName.StartsWith(".joy-upgrade-journal.json.tmp", StringComparison.OrdinalIgnoreCase)) {
                        return "Refusing to remove unexpected directory or reparse point at journal temp path: " + childPath;
                    }
                    return "Refusing to modify installation directory with symlink or reparse upgrade control entry: " + childPath;
                }
                if (!exists) {
                    continue;
                }

                if (string.Equals(childName, UninstallJournalFileName, StringComparison.OrdinalIgnoreCase) ||
                    childName.StartsWith(UninstallJournalTempPrefix, StringComparison.OrdinalIgnoreCase) ||
                    childName.StartsWith(".joy-uninstall", StringComparison.OrdinalIgnoreCase)) {
                    return "Refusing to modify installation directory while a pending uninstall journal is present; finish the pending uninstall first: " + childPath;
                } else if (string.Equals(childName, LockFileName, StringComparison.OrdinalIgnoreCase)) {
                    if (isDir) {
                        return "Refusing to modify installation directory with directory lock entry: " + childPath;
                    }
                } else if (string.Equals(childName, JournalFileName, StringComparison.OrdinalIgnoreCase)) {
                    if (!allowActiveJournalFile) {
                        return "Unexpected upgrade journal entry present during preflight: " + childPath;
                    }
                    if (isDir) {
                        return "Refusing to modify installation directory with directory journal entry: " + childPath;
                    }
                } else if (IsJournalTempFileName(childName)) {
                    if (isDir) {
                        return "Refusing to remove unexpected directory or reparse point at journal temp path: " + childPath;
                    }
                } else if (IsTokenPrefixedDirName(childName, StageDirPrefix)) {
                    if (!isDir) {
                        return "Refusing to remove unexpected non-directory or reparse point at staging path: " + childPath;
                    }
                    if (!allowStaleTokenDirs &&
                        (string.IsNullOrEmpty(allowedActiveStageDirName) ||
                         !string.Equals(childName, allowedActiveStageDirName, StringComparison.OrdinalIgnoreCase))) {
                        return "Unexpected stale upgrade staging directory remains in installation directory: " + childPath;
                    }
                } else if (IsTokenPrefixedDirName(childName, QuarantineDirPrefix)) {
                    if (!isDir) {
                        return "Refusing to remove unexpected non-directory or reparse point at quarantine path: " + childPath;
                    }
                    if (!allowStaleTokenDirs) {
                        return "Unexpected stale upgrade quarantine directory remains in installation directory: " + childPath;
                    }
                } else if (childName.StartsWith(BackupDirPrefix, StringComparison.OrdinalIgnoreCase) &&
                           childName.Length > BackupDirPrefix.Length) {
                    if (!isDir) {
                        return "Refusing to modify installation directory with unsafe backup entry: " + childPath;
                    }
                } else {
                    if (childName.StartsWith(".joy-upgrade-journal.json.tmp", StringComparison.OrdinalIgnoreCase) && isDir) {
                        return "Refusing to remove unexpected directory or reparse point at journal temp path: " + childPath;
                    }
                    return "Refusing to modify installation directory with unrecognized upgrade control entry '" +
                           childName + "': " + childPath;
                }
            }
            return null;
        }

        private static bool IsLowerHex(string value, int expectedLen) {
            if (string.IsNullOrEmpty(value) || value.Length != expectedLen) return false;
            for (int i = 0; i < expectedLen; i++) {
                char c = value[i];
                if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
            }
            return true;
        }

        private static string BytesToLowerHex(byte[] hash) {
            StringBuilder hex = new StringBuilder(hash.Length * 2);
            for (int i = 0; i < hash.Length; i++) {
                hex.Append(hash[i].ToString("x2"));
            }
            return hex.ToString();
        }

        private static string ComputeFileSha256Hex(string filePath) {
            using (FileStream fs = new FileStream(
                filePath,
                FileMode.Open,
                FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete))
            using (SHA256 sha = SHA256.Create()) {
                return BytesToLowerHex(sha.ComputeHash(fs));
            }
        }

        private static void CollectDirectoryManifestLines(
            string currentDir,
            string relativePrefix,
            List<string> lines)
        {
            foreach (string child in Directory.GetFileSystemEntries(currentDir)) {
                FileAttributes attrs;
                if (!TryGetAttributes(child, out attrs) || (attrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Missing or reparse entry encountered while computing tree fingerprint: " + child);
                }
                string childName = Path.GetFileName(child);
                string rel = string.IsNullOrEmpty(relativePrefix)
                    ? childName
                    : (relativePrefix + "/" + childName);
                string relLower = rel.ToLowerInvariant();
                if ((attrs & FileAttributes.Directory) != 0) {
                    lines.Add("D:" + relLower + "\n");
                    CollectDirectoryManifestLines(child, rel, lines);
                } else {
                    FileInfo fi = new FileInfo(child);
                    if (!fi.Exists || fi.Length < 0) {
                        throw new InvalidOperationException("Missing file while computing fingerprint: " + child);
                    }
                    lines.Add(
                        "F:" + relLower + ":" +
                        fi.Length.ToString(CultureInfo.InvariantCulture) + ":" +
                        ComputeFileSha256Hex(child) + "\n");
                }
            }
        }

        private static bool IsSetupOnlyRootScript(string segment) {
            for (int i = 0; i < SetupOnlyRootScripts.Length; i++) {
                if (string.Equals(segment, SetupOnlyRootScripts[i], StringComparison.OrdinalIgnoreCase)) {
                    return true;
                }
            }
            return false;
        }

        private static bool IsSafeSegment(string name) {
            if (string.IsNullOrWhiteSpace(name)) return false;
            if (name == "." || name == "..") return false;
            for (int i = 0; i < name.Length; i++) {
                char c = name[i];
                if (c < 0x20 || c == '\\' || c == '/' || c == ':') return false;
            }
            return true;
        }

        private static bool TryGetAttributes(string targetPath, out FileAttributes attrs) {
            try {
                attrs = File.GetAttributes(targetPath);
                return true;
            } catch (FileNotFoundException) {
                attrs = 0;
                return false;
            } catch (DirectoryNotFoundException) {
                attrs = 0;
                return false;
            }
        }

        private static bool TryParseStringMapDocument(
            string jsonText,
            out Dictionary<string, string> result)
        {
            result = null;
            if (string.IsNullOrWhiteSpace(jsonText)) return false;
            try {
                int pos = 0;
                if (jsonText.Length > 0 && jsonText[0] == '\uFEFF') pos = 1;
                Dictionary<string, string> parsed = ParseStringMap(jsonText, ref pos);
                SkipWhitespace(jsonText, ref pos);
                if (pos != jsonText.Length) return false;
                result = parsed;
                return true;
            } catch {
                result = null;
                return false;
            }
        }

        private static bool TryParseHostCapabilitiesFiles(
            string jsonText,
            out List<HostCapabilityFileEntry> files)
        {
            files = null;
            if (string.IsNullOrWhiteSpace(jsonText)) return false;
            try {
                int pos = 0;
                if (jsonText.Length > 0 && jsonText[0] == '\uFEFF') pos = 1;
                SkipWhitespace(jsonText, ref pos);
                if (pos >= jsonText.Length || jsonText[pos] != '{') return false;
                pos++;

                List<HostCapabilityFileEntry> parsedFiles = null;
                bool sawFiles = false;
                SkipWhitespace(jsonText, ref pos);
                if (pos < jsonText.Length && jsonText[pos] == '}') return false;

                while (true) {
                    SkipWhitespace(jsonText, ref pos);
                    string key = ParseJsonString(jsonText, ref pos);
                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length || jsonText[pos] != ':') return false;
                    pos++;
                    SkipWhitespace(jsonText, ref pos);

                    if (string.Equals(key, "files", StringComparison.Ordinal)) {
                        if (sawFiles) return false;
                        sawFiles = true;
                        parsedFiles = ParseHostFileEntryArray(jsonText, ref pos);
                    } else {
                        SkipJsonValue(jsonText, ref pos);
                    }

                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length) return false;
                    if (jsonText[pos] == '}') {
                        pos++;
                        break;
                    }
                    if (jsonText[pos] != ',') return false;
                    pos++;
                }

                SkipWhitespace(jsonText, ref pos);
                if (pos != jsonText.Length || !sawFiles || parsedFiles == null) return false;
                files = parsedFiles;
                return true;
            } catch {
                files = null;
                return false;
            }
        }

        private static List<HostCapabilityFileEntry> ParseHostFileEntryArray(string text, ref int pos) {
            if (pos >= text.Length || text[pos] != '[') throw new FormatException("Expected '['.");
            pos++;
            List<HostCapabilityFileEntry> entries = new List<HostCapabilityFileEntry>();
            SkipWhitespace(text, ref pos);
            if (pos < text.Length && text[pos] == ']') {
                pos++;
                return entries;
            }
            while (true) {
                SkipWhitespace(text, ref pos);
                if (pos >= text.Length || text[pos] != '{') throw new FormatException("Expected '{'.");
                pos++;

                string entryPath = null;
                long entryBytes = -1;
                string entrySha256 = null;
                bool sawPath = false;
                bool sawBytes = false;
                bool sawSha256 = false;
                SkipWhitespace(text, ref pos);
                if (pos < text.Length && text[pos] == '}') throw new FormatException("Empty file entry.");

                while (true) {
                    SkipWhitespace(text, ref pos);
                    string prop = ParseJsonString(text, ref pos);
                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length || text[pos] != ':') throw new FormatException("Expected ':'.");
                    pos++;
                    SkipWhitespace(text, ref pos);

                    if (string.Equals(prop, "path", StringComparison.Ordinal)) {
                        if (sawPath) throw new FormatException("Duplicate path.");
                        sawPath = true;
                        entryPath = ParseJsonString(text, ref pos);
                    } else if (string.Equals(prop, "bytes", StringComparison.Ordinal)) {
                        if (sawBytes) throw new FormatException("Duplicate bytes.");
                        sawBytes = true;
                        entryBytes = ParseNonNegativeJsonInt64(text, ref pos);
                    } else if (string.Equals(prop, "sha256", StringComparison.Ordinal)) {
                        if (sawSha256) throw new FormatException("Duplicate sha256.");
                        sawSha256 = true;
                        entrySha256 = ParseJsonString(text, ref pos);
                    } else {
                        SkipJsonValue(text, ref pos);
                    }

                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length) throw new FormatException("Unterminated file entry.");
                    if (text[pos] == '}') {
                        pos++;
                        break;
                    }
                    if (text[pos] != ',') throw new FormatException("Expected ','.");
                    pos++;
                }

                if (!sawPath || !sawBytes || !sawSha256 ||
                    string.IsNullOrEmpty(entryPath) || entryBytes < 0 || string.IsNullOrEmpty(entrySha256)) {
                    throw new FormatException("Missing path/bytes/sha256.");
                }
                HostCapabilityFileEntry item = new HostCapabilityFileEntry();
                item.Path = entryPath;
                item.Bytes = entryBytes;
                item.Sha256 = entrySha256;
                entries.Add(item);

                SkipWhitespace(text, ref pos);
                if (pos >= text.Length) throw new FormatException("Unterminated files array.");
                if (text[pos] == ']') {
                    pos++;
                    return entries;
                }
                if (text[pos] != ',') throw new FormatException("Expected ','.");
                pos++;
            }
        }

        private static long ParseNonNegativeJsonInt64(string text, ref int pos) {
            if (pos >= text.Length) throw new FormatException("Expected integer.");
            int start = pos;
            if (text[pos] == '0') {
                pos++;
                if (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') {
                    throw new FormatException("Leading zero.");
                }
            } else if (text[pos] >= '1' && text[pos] <= '9') {
                while (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') pos++;
            } else {
                throw new FormatException("Invalid integer.");
            }
            if (pos < text.Length && (text[pos] == '.' || text[pos] == 'e' || text[pos] == 'E')) {
                throw new FormatException("Non-integer number.");
            }
            long parsed;
            if (!long.TryParse(
                text.Substring(start, pos - start),
                NumberStyles.None,
                CultureInfo.InvariantCulture,
                out parsed))
            {
                throw new FormatException("Integer overflow.");
            }
            return parsed;
        }

        private static void AppendJsonString(StringBuilder sb, string value) {
            if (value == null) {
                sb.Append("null");
                return;
            }
            sb.Append('"');
            for (int i = 0; i < value.Length; i++) {
                char c = value[i];
                switch (c) {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) {
                            sb.Append("\\u");
                            sb.Append(((int)c).ToString("x4"));
                        } else {
                            sb.Append(c);
                        }
                        break;
                }
            }
            sb.Append('"');
        }

        private static void AppendJsonStringArray(StringBuilder sb, string[] values) {
            if (values == null) {
                sb.Append("[]");
                return;
            }
            sb.Append('[');
            for (int i = 0; i < values.Length; i++) {
                if (i > 0) sb.Append(", ");
                AppendJsonString(sb, values[i]);
            }
            sb.Append(']');
        }

        private static void AppendJsonStringMap(StringBuilder sb, Dictionary<string, string> values) {
            if (values == null) {
                sb.Append("{}");
                return;
            }
            List<string> keys = new List<string>(values.Keys);
            keys.Sort(StringComparer.Ordinal);
            sb.Append('{');
            for (int i = 0; i < keys.Count; i++) {
                if (i > 0) sb.Append(", ");
                string k = keys[i];
                AppendJsonString(sb, k);
                sb.Append(": ");
                AppendJsonString(sb, values[k]);
            }
            sb.Append('}');
        }

        private static Dictionary<string, string> ParseStringMap(string text, ref int pos) {
            SkipWhitespace(text, ref pos);
            if (pos >= text.Length || text[pos] != '{') throw new FormatException("Expected '{'.");
            pos++;
            Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.Ordinal);
            SkipWhitespace(text, ref pos);
            if (pos < text.Length && text[pos] == '}') {
                pos++;
                return map;
            }
            while (true) {
                SkipWhitespace(text, ref pos);
                string k = ParseJsonString(text, ref pos);
                if (map.ContainsKey(k)) throw new FormatException("Duplicate key in string map.");
                SkipWhitespace(text, ref pos);
                if (pos >= text.Length || text[pos] != ':') throw new FormatException("Expected ':'.");
                pos++;
                SkipWhitespace(text, ref pos);
                string v = ParseJsonString(text, ref pos);
                map[k] = v;
                SkipWhitespace(text, ref pos);
                if (pos >= text.Length) throw new FormatException("Unterminated string map.");
                if (text[pos] == '}') {
                    pos++;
                    return map;
                }
                if (text[pos] != ',') throw new FormatException("Expected ','.");
                pos++;
            }
        }

        private static void SkipWhitespace(string text, ref int pos) {
            while (pos < text.Length) {
                char c = text[pos];
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') pos++;
                else break;
            }
        }

        private static string ParseJsonString(string text, ref int pos) {
            if (pos >= text.Length || text[pos] != '"') throw new FormatException("Expected string.");
            pos++;
            StringBuilder sb = new StringBuilder();
            while (pos < text.Length) {
                char c = text[pos++];
                if (c == '"') return sb.ToString();
                if (c < 0x20) throw new FormatException("Control char in string.");
                if (c == '\\') {
                    if (pos >= text.Length) throw new FormatException("Unterminated escape.");
                    char esc = text[pos++];
                    switch (esc) {
                        case '"': sb.Append('"'); break;
                        case '\\': sb.Append('\\'); break;
                        case '/': sb.Append('/'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'u':
                            if (pos + 4 > text.Length) throw new FormatException("Invalid unicode escape.");
                            sb.Append((char)Convert.ToInt32(text.Substring(pos, 4), 16));
                            pos += 4;
                            break;
                        default:
                            throw new FormatException("Invalid escape.");
                    }
                } else {
                    sb.Append(c);
                }
            }
            throw new FormatException("Unterminated string.");
        }

        private static string[] ParseStringArray(string text, ref int pos) {
            if (pos >= text.Length || text[pos] != '[') throw new FormatException("Expected array.");
            pos++;
            List<string> list = new List<string>();
            SkipWhitespace(text, ref pos);
            if (pos < text.Length && text[pos] == ']') {
                pos++;
                return list.ToArray();
            }
            while (true) {
                SkipWhitespace(text, ref pos);
                list.Add(ParseJsonString(text, ref pos));
                SkipWhitespace(text, ref pos);
                if (pos >= text.Length) throw new FormatException("Unterminated array.");
                if (text[pos] == ']') {
                    pos++;
                    return list.ToArray();
                }
                if (text[pos] != ',') throw new FormatException("Expected ','.");
                pos++;
            }
        }

        private static void SkipJsonValue(string text, ref int pos) {
            SkipWhitespace(text, ref pos);
            if (pos >= text.Length) throw new FormatException("Unexpected EOF.");
            char c = text[pos];
            if (c == '"') {
                ParseJsonString(text, ref pos);
            } else if (c == '{') {
                pos++;
                SkipWhitespace(text, ref pos);
                if (pos < text.Length && text[pos] == '}') { pos++; return; }
                while (true) {
                    SkipWhitespace(text, ref pos);
                    ParseJsonString(text, ref pos);
                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length || text[pos] != ':') throw new FormatException("Expected ':'.");
                    pos++;
                    SkipJsonValue(text, ref pos);
                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length) throw new FormatException("Unterminated object.");
                    if (text[pos] == '}') { pos++; return; }
                    if (text[pos] != ',') throw new FormatException("Expected ','.");
                    pos++;
                }
            } else if (c == '[') {
                pos++;
                SkipWhitespace(text, ref pos);
                if (pos < text.Length && text[pos] == ']') { pos++; return; }
                while (true) {
                    SkipJsonValue(text, ref pos);
                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length) throw new FormatException("Unterminated array.");
                    if (text[pos] == ']') { pos++; return; }
                    if (text[pos] != ',') throw new FormatException("Expected ','.");
                    pos++;
                }
            } else if (c == 't') {
                ConsumeLiteral(text, ref pos, "true");
            } else if (c == 'f') {
                ConsumeLiteral(text, ref pos, "false");
            } else if (c == 'n') {
                ConsumeLiteral(text, ref pos, "null");
            } else if (c == '-' || (c >= '0' && c <= '9')) {
                SkipJsonNumber(text, ref pos);
            } else {
                throw new FormatException("Invalid JSON token.");
            }
        }

        private static void ConsumeLiteral(string text, ref int pos, string literal) {
            if (pos + literal.Length > text.Length ||
                !string.Equals(text.Substring(pos, literal.Length), literal, StringComparison.Ordinal)) {
                throw new FormatException("Invalid literal.");
            }
            pos += literal.Length;
        }

        private static void SkipJsonNumber(string text, ref int pos) {
            if (text[pos] == '-') {
                pos++;
                if (pos >= text.Length) throw new FormatException("Invalid number.");
            }
            if (text[pos] == '0') {
                pos++;
                if (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') throw new FormatException("Leading zero.");
            } else if (text[pos] >= '1' && text[pos] <= '9') {
                while (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') pos++;
            } else {
                throw new FormatException("Invalid number.");
            }
            if (pos < text.Length && text[pos] == '.') {
                pos++;
                if (pos >= text.Length || text[pos] < '0' || text[pos] > '9') throw new FormatException("Invalid fraction.");
                while (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') pos++;
            }
            if (pos < text.Length && (text[pos] == 'e' || text[pos] == 'E')) {
                pos++;
                if (pos < text.Length && (text[pos] == '+' || text[pos] == '-')) pos++;
                if (pos >= text.Length || text[pos] < '0' || text[pos] > '9') throw new FormatException("Invalid exponent.");
                while (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') pos++;
            }
        }
    }
}`;

export function buildSetupJoyMediaPs1(version) {
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    throw new IsolatedInstallError(
      'INVALID_PAYLOAD',
      `Invalid installer script version: ${JSON.stringify(version)}`,
    );
  }
  const psRequiredFiles = WINDOWS_INSTALL_REQUIRED_FILES.map((rel) => `'${rel}'`).join(',\n    ');
  const psOwnedRootMetadataAndShims = OWNED_ROOT_METADATA_AND_SHIMS.map((rel) => `'${rel}'`).join(
    ',\n    ',
  );
  const psLegacyKnownOwnedFiles = LEGACY_KNOWN_OWNED_FILES.map((rel) => `'${rel}'`).join(',\n    ');
  return `# JOY Media Windows Installer Setup Script
param (
    [switch]$Silent = $false,
    [string]$InstallPath = "$env:LOCALAPPDATA\\Programs\\JOY Media"
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($InstallPath)) {
    throw "InstallPath must be a non-empty directory path."
}

if (-not ('JoyMedia.SetupWin32Path' -as [type])) {
    Add-Type -TypeDefinition @'
${SETUP_WIN32_CSHARP_SOURCE}
'@
}

$script:RequiredPayloadFiles = @(
    ${psRequiredFiles}
)
$script:OwnedRootMetadataAndShims = @(
    ${psOwnedRootMetadataAndShims}
)
$script:LegacyKnownOwnedFiles = @(
    ${psLegacyKnownOwnedFiles}
)
$script:ManagedReplaceDefaults = @(
    'resources',
    'bin',
    'locales',
    'uninstall.cmd',
    'joy.cmd',
    'joy-media.cmd'
)
$script:LockFileName = '.joy-upgrade.lock'
$script:JournalFileName = '.joy-upgrade-journal.json'
$script:JournalTempPrefix = '.joy-upgrade-journal.json.tmp-'
$script:UninstallJournalFileName = '.joy-uninstall-journal.json'
$script:UninstallJournalTempPrefix = '.joy-uninstall-journal.json.tmp-'
$script:StageDirPrefix = '.joy-upgrade-stage-'
$script:BackupDirPrefix = '.joy-upgrade-backup-'
$script:QuarantineDirPrefix = '.joy-upgrade-quarantine-'
$script:StageFingerprintsFileName = '.joy-stage-fingerprints.json'
$script:StageMovedDirName = '.joy-moved'

function Test-SafeSingleSegmentName([string]$Name) {
    if ([string]::IsNullOrWhiteSpace($Name)) { return $false }
    if ($Name -eq '.' -or $Name -eq '..') { return $false }
    for ($i = 0; $i -lt $Name.Length; $i++) {
        $ch = [int][char]$Name[$i]
        if ($ch -lt 0x20 -or $Name[$i] -eq '\\' -or $Name[$i] -eq '/' -or $Name[$i] -eq ':') {
            return $false
        }
    }
    return $true
}

function Test-LowerHex32([string]$Value) {
    if ([string]::IsNullOrEmpty($Value) -or $Value.Length -ne 32) { return $false }
    return ($Value -cmatch '^[0-9a-f]{32}$')
}

function Test-JournalTempFileName([string]$Name) {
    if ([string]::IsNullOrEmpty($Name) -or -not $Name.StartsWith($script:JournalTempPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $false
    }
    return (Test-LowerHex32 ($Name.Substring($script:JournalTempPrefix.Length).ToLowerInvariant()))
}

function Test-TokenPrefixedDirName([string]$Name, [string]$Prefix) {
    if ([string]::IsNullOrEmpty($Name) -or -not $Name.StartsWith($Prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $false
    }
    return (Test-LowerHex32 ($Name.Substring($Prefix.Length).ToLowerInvariant()))
}

function Test-StageInternalWitnessName([string]$Name) {
    if ([string]::IsNullOrEmpty($Name)) { return $false }
    return (
        $Name -ieq $script:StageFingerprintsFileName -or
        $Name -ieq $script:StageMovedDirName
    )
}

function Test-ReservedUpgradeControlName([string]$Name) {
    if ([string]::IsNullOrEmpty($Name)) { return $false }
    return (
        (Test-StageInternalWitnessName $Name) -or
        $Name.StartsWith('.joy-upgrade', [System.StringComparison]::OrdinalIgnoreCase) -or
        $Name.StartsWith('.joy-uninstall', [System.StringComparison]::OrdinalIgnoreCase)
    )
}

function Get-EntryAttributesOrNull([string]$TargetPath) {
    try {
        return [System.IO.File]::GetAttributes($TargetPath)
    } catch [System.IO.FileNotFoundException] {
        return $null
    } catch [System.IO.DirectoryNotFoundException] {
        return $null
    }
}

function Test-EntryExists([string]$TargetPath) {
    return ($null -ne (Get-EntryAttributesOrNull $TargetPath))
}

function Move-InstallEntry([string]$From, [string]$To) {
    $attrs = Get-EntryAttributesOrNull $From
    if ($null -eq $attrs) { return }
    if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
        [System.IO.Directory]::Move($From, $To)
    } else {
        [System.IO.File]::Move($From, $To)
    }
}

function Remove-InstallEntryIfExists([string]$TargetPath) {
    $attrs = Get-EntryAttributesOrNull $TargetPath
    if ($null -eq $attrs) { return }
    if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
        [System.IO.Directory]::Delete($TargetPath, $true)
    } else {
        [System.IO.File]::Delete($TargetPath)
    }
}

function Test-PathsOverlap([string]$PathA, [string]$PathB) {
    $a = $PathA.Replace('/', '\\').TrimEnd('\\')
    $b = $PathB.Replace('/', '\\').TrimEnd('\\')
    return (
        $a -ieq $b -or
        $a.StartsWith($b + '\\', [System.StringComparison]::OrdinalIgnoreCase) -or
        $b.StartsWith($a + '\\', [System.StringComparison]::OrdinalIgnoreCase)
    )
}

function Get-AncestorChain([string]$PathRoot, [string]$ResolvedTarget) {
    $trimmedRoot = $PathRoot.TrimEnd('\\', '/')
    $normalizedRoot = if ($trimmedRoot.EndsWith(':')) { $trimmedRoot + '\\' } else { $trimmedRoot }
    $chain = New-Object 'System.Collections.Generic.List[string]'
    $cursor = $ResolvedTarget
    while (-not [string]::IsNullOrEmpty($cursor)) {
        $trimmedCursor = $cursor.TrimEnd('\\', '/')
        if ($trimmedCursor -ieq $trimmedRoot) {
            $chain.Add($normalizedRoot)
            break
        }
        $chain.Add($trimmedCursor)
        $parent = [System.IO.Path]::GetDirectoryName($trimmedCursor)
        if ([string]::IsNullOrEmpty($parent) -or $parent -ieq $trimmedCursor) {
            $chain.Add($normalizedRoot)
            break
        }
        $cursor = $parent
    }
    $chain.Reverse()
    return ,$chain
}

function Resolve-CanonicalInstallDestination([string]$LexicalInstall, [string]$LexicalSource, [string]$CanonicalSource) {
    $installRoot = [System.IO.Path]::GetPathRoot($LexicalInstall)
    if ([string]::IsNullOrWhiteSpace($installRoot) -or $LexicalInstall -match '^[a-zA-Z]:$' -or $LexicalInstall -ieq $installRoot.TrimEnd('\\', '/')) {
        throw "Refusing to install JOY Media directly into filesystem root: $LexicalInstall"
    }

    $chain = Get-AncestorChain $installRoot $LexicalInstall
    $deepestExistingIdx = -1
    for ($idx = 0; $idx -lt $chain.Count; $idx++) {
        $component = $chain[$idx]
        $attrs = Get-EntryAttributesOrNull $component
        if ($null -eq $attrs) {
            if ($idx -eq 0) {
                throw "Installation drive or root path does not exist: $component"
            }
            break
        }
        if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refusing to install JOY Media into or beneath a symlink or junction directory: $component"
        }
        if (($attrs -band [System.IO.FileAttributes]::Directory) -eq 0) {
            if ($idx -eq ($chain.Count - 1)) {
                throw "Refusing to install JOY Media over an existing file: $LexicalInstall"
            }
            throw "Refusing to install JOY Media beneath an existing file: $component"
        }
        $deepestExistingIdx = $idx
    }

    $canonicalCombined = [JoyMedia.SetupWin32Path]::ResolveExistingFinalPath($chain[$deepestExistingIdx])
    for ($idx = $deepestExistingIdx + 1; $idx -lt $chain.Count; $idx++) {
        $childName = [System.IO.Path]::GetFileName($chain[$idx])
        $canonicalCombined = $canonicalCombined.TrimEnd('\\', '/') + '\\' + $childName
    }

    $canonicalRoot = [System.IO.Path]::GetPathRoot($canonicalCombined)
    if ([string]::IsNullOrWhiteSpace($canonicalRoot) -or $canonicalCombined.TrimEnd('\\', '/') -ieq $canonicalRoot.TrimEnd('\\', '/')) {
        throw "Refusing to install JOY Media directly into filesystem root: $LexicalInstall"
    }
    $canonicalTarget = $canonicalCombined.TrimEnd('\\', '/')

    if ($env:SystemRoot) {
        $sysRoot = [System.IO.Path]::GetFullPath($env:SystemRoot).TrimEnd('\\', '/')
        if ((Test-PathsOverlap $LexicalInstall $sysRoot) -or (Test-PathsOverlap $canonicalTarget $sysRoot)) {
            throw "Refusing to install JOY Media into a system directory: $LexicalInstall"
        }
        if ([System.IO.Directory]::Exists($sysRoot)) {
            $canonicalSysRoot = [JoyMedia.SetupWin32Path]::ResolveExistingFinalPath($sysRoot).TrimEnd('\\', '/')
            if ((Test-PathsOverlap $LexicalInstall $canonicalSysRoot) -or (Test-PathsOverlap $canonicalTarget $canonicalSysRoot)) {
                throw "Refusing to install JOY Media into a system directory: $LexicalInstall"
            }
        }
    }

    if (
        (Test-PathsOverlap $LexicalSource $LexicalInstall) -or
        (Test-PathsOverlap $CanonicalSource $LexicalInstall) -or
        (Test-PathsOverlap $LexicalSource $canonicalTarget) -or
        (Test-PathsOverlap $CanonicalSource $canonicalTarget)
    ) {
        throw "Refusing to install JOY Media into or overlapping the installer source directory ($LexicalSource -> $LexicalInstall)."
    }

    return $canonicalTarget
}

function Get-InstallerMutexName([string]$CanonicalInstall) {
    $normalized = $CanonicalInstall.Replace('/', '\\').TrimEnd('\\').ToLowerInvariant()
    $utf8 = [System.Text.Encoding]::UTF8.GetBytes($normalized)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha.ComputeHash($utf8)
        $hex = ([System.BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
        return ('Local\\JoyMediaInstaller_' + $hex)
    } finally {
        $sha.Dispose()
    }
}

function Test-RegularNonReparseRelativeFile([string]$RootDir, [string]$RelativePath, [bool]$RequireNonEmpty) {
    $rootAttrs = Get-EntryAttributesOrNull $RootDir
    if ($null -eq $rootAttrs) { return $false }
    if (($rootAttrs -band [System.IO.FileAttributes]::Directory) -eq 0 -or ($rootAttrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        return $false
    }

    $segments = @($RelativePath -split '[\\/]' | Where-Object { $_ -ne '' })
    if ($segments.Count -eq 0) { return $false }

    $cursor = $RootDir
    for ($i = 0; $i -lt $segments.Count; $i++) {
        $seg = $segments[$i]
        if (-not (Test-SafeSingleSegmentName $seg)) { return $false }
        $cursor = [System.IO.Path]::Combine($cursor, $seg)
        $attrs = Get-EntryAttributesOrNull $cursor
        if ($null -eq $attrs) { return $false }
        if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
        if ($i -lt ($segments.Count - 1)) {
            if (($attrs -band [System.IO.FileAttributes]::Directory) -eq 0) { return $false }
        } else {
            if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) { return $false }
            if ($RequireNonEmpty) {
                $fi = New-Object System.IO.FileInfo($cursor)
                if (-not $fi.Exists -or $fi.Length -le 0) { return $false }
            }
        }
    }
    return $true
}

function Test-HasPositiveJoyInstallationEvidence([string]$RootDir) {
    return ([JoyMedia.SetupWin32Path]::HasPositiveJoyInstallationEvidence($RootDir))
}

function Assert-UpgradeControlEntriesWellFormed(
    [string]$InstallDir,
    [string]$AllowedActiveStageDirName = $null,
    [bool]$AllowStaleTokenDirs = $false,
    [bool]$AllowActiveJournalFile = $false
) {
    $ctrlErr = [JoyMedia.SetupWin32Path]::ValidateInstallControlEntriesOrError(
        $InstallDir,
        $AllowedActiveStageDirName,
        $AllowStaleTokenDirs,
        $AllowActiveJournalFile
    )
    if ($null -ne $ctrlErr) {
        throw (New-Object System.InvalidOperationException($ctrlErr))
    }
}

function Remove-SafeDirectoryRecursive([string]$DirPath) {
    $attrs = Get-EntryAttributesOrNull $DirPath
    if ($null -eq $attrs) { return }
    if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        [System.IO.Directory]::Delete($DirPath, $false)
        return
    }
    foreach ($child in [System.IO.Directory]::GetFileSystemEntries($DirPath)) {
        $cAttrs = Get-EntryAttributesOrNull $child
        if ($null -eq $cAttrs) { continue }
        if (($cAttrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
            Remove-SafeDirectoryRecursive $child
        } else {
            if (($cAttrs -band [System.IO.FileAttributes]::ReadOnly) -ne 0) {
                [System.IO.File]::SetAttributes($child, ($cAttrs -band (-bnot [System.IO.FileAttributes]::ReadOnly)))
            }
            [System.IO.File]::Delete($child)
        }
    }
    if (($attrs -band [System.IO.FileAttributes]::ReadOnly) -ne 0) {
        [System.IO.File]::SetAttributes($DirPath, ($attrs -band (-bnot [System.IO.FileAttributes]::ReadOnly)))
    }
    [System.IO.Directory]::Delete($DirPath, $false)
}

function Remove-RegularNonReparseFileIfExists([string]$FilePath) {
    $attrs = Get-EntryAttributesOrNull $FilePath
    if ($null -eq $attrs) { return }
    if ((($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) -or (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
        throw (New-Object System.InvalidOperationException("Refusing to remove unexpected directory or reparse point at regular file path: $FilePath"))
    }
    if (($attrs -band [System.IO.FileAttributes]::ReadOnly) -ne 0) {
        [System.IO.File]::SetAttributes($FilePath, ($attrs -band (-bnot [System.IO.FileAttributes]::ReadOnly)))
    }
    [System.IO.File]::Delete($FilePath)
}

function Remove-SafeEntryRecursive([string]$TargetPath) {
    $attrs = Get-EntryAttributesOrNull $TargetPath
    if ($null -eq $attrs) { return }
    if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
        Remove-SafeDirectoryRecursive $TargetPath
    } else {
        if (($attrs -band [System.IO.FileAttributes]::ReadOnly) -ne 0) {
            [System.IO.File]::SetAttributes($TargetPath, ($attrs -band (-bnot [System.IO.FileAttributes]::ReadOnly)))
        }
        [System.IO.File]::Delete($TargetPath)
    }
}

function Clear-JournalTempFiles([string]$InstallDir, [bool]$ThrowOnError = $false) {
    if (-not [System.IO.Directory]::Exists($InstallDir)) { return }
    $firstTempErr = $null
    $candidates = $null
    try {
        $candidates = [System.IO.Directory]::GetFileSystemEntries($InstallDir, ($script:JournalTempPrefix + '*'))
    } catch {
        if ($ThrowOnError) { throw }
        return
    }
    foreach ($tmpFile in $candidates) {
        $tmpName = [System.IO.Path]::GetFileName($tmpFile)
        if (-not (Test-JournalTempFileName $tmpName)) { continue }
        try {
            $attrs = Get-EntryAttributesOrNull $tmpFile
            if ($null -eq $attrs) { continue }
            if ((($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) -or (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
                if ($ThrowOnError) {
                    throw (New-Object System.InvalidOperationException("Refusing to remove unexpected directory or reparse point at journal temp path: $tmpFile"))
                }
                continue
            }
            if (($attrs -band [System.IO.FileAttributes]::ReadOnly) -ne 0) {
                [System.IO.File]::SetAttributes($tmpFile, ($attrs -band (-bnot [System.IO.FileAttributes]::ReadOnly)))
            }
            [System.IO.File]::Delete($tmpFile)
        } catch {
            if ($ThrowOnError -and $null -eq $firstTempErr) {
                $firstTempErr = $_.Exception
            }
        }
    }
    if ($ThrowOnError -and $null -ne $firstTempErr) {
        throw $firstTempErr
    }
}

function Test-HasRemainingJournalTempFiles([string]$InstallDir) {
    if (-not [System.IO.Directory]::Exists($InstallDir)) { return $false }
    foreach ($tmpEntry in [System.IO.Directory]::GetFileSystemEntries($InstallDir, ($script:JournalTempPrefix + '*'))) {
        $tmpName = [System.IO.Path]::GetFileName($tmpEntry)
        if ((Test-JournalTempFileName $tmpName) -and (Test-EntryExists $tmpEntry)) {
            return $true
        }
    }
    return $false
}

function Clear-StaleUpgradeArtifacts([string]$InstallDir, [bool]$RequireCleanJournalTemps = $false) {
    if (-not [System.IO.Directory]::Exists($InstallDir)) { return }
    Assert-UpgradeControlEntriesWellFormed $InstallDir $null $true $false
    Clear-JournalTempFiles $InstallDir $RequireCleanJournalTemps
    if ($RequireCleanJournalTemps -and (Test-HasRemainingJournalTempFiles $InstallDir)) {
        throw (New-Object System.IO.IOException("Stale upgrade journal temporary file remains in installation directory: $InstallDir"))
    }
    foreach ($staleStage in [System.IO.Directory]::GetFileSystemEntries($InstallDir, ($script:StageDirPrefix + '*'))) {
        if (-not (Test-TokenPrefixedDirName ([System.IO.Path]::GetFileName($staleStage)) $script:StageDirPrefix)) {
            continue
        }
        $stageAttrs = Get-EntryAttributesOrNull $staleStage
        if ($null -eq $stageAttrs) { continue }
        if ((($stageAttrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) -or (($stageAttrs -band [System.IO.FileAttributes]::Directory) -eq 0)) {
            throw (New-Object System.InvalidOperationException("Refusing to remove unexpected non-directory or reparse point at staging path: $staleStage"))
        }
        Remove-SafeDirectoryRecursive $staleStage
        if (Test-EntryExists $staleStage) {
            throw (New-Object System.IO.IOException("Unable to remove stale upgrade staging directory: $staleStage"))
        }
    }
    foreach ($staleQuarantine in [System.IO.Directory]::GetFileSystemEntries($InstallDir, ($script:QuarantineDirPrefix + '*'))) {
        if (-not (Test-TokenPrefixedDirName ([System.IO.Path]::GetFileName($staleQuarantine)) $script:QuarantineDirPrefix)) {
            continue
        }
        $quarantineAttrs = Get-EntryAttributesOrNull $staleQuarantine
        if ($null -eq $quarantineAttrs) { continue }
        if ((($quarantineAttrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) -or (($quarantineAttrs -band [System.IO.FileAttributes]::Directory) -eq 0)) {
            throw (New-Object System.InvalidOperationException("Refusing to remove unexpected non-directory or reparse point at quarantine path: $staleQuarantine"))
        }
        Remove-SafeDirectoryRecursive $staleQuarantine
        if (Test-EntryExists $staleQuarantine) {
            throw (New-Object System.IO.IOException("Unable to remove stale upgrade quarantine directory: $staleQuarantine"))
        }
    }
    foreach ($staleBackup in [System.IO.Directory]::GetFileSystemEntries($InstallDir, ($script:BackupDirPrefix + '*'))) {
        $backupAttrs = Get-EntryAttributesOrNull $staleBackup
        if ($null -eq $backupAttrs) { continue }
        if ((($backupAttrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) -or (($backupAttrs -band [System.IO.FileAttributes]::Directory) -eq 0)) {
            throw (New-Object System.InvalidOperationException("Refusing to modify installation directory with unsafe backup entry: $staleBackup"))
        }
        if (-not (Test-TokenPrefixedDirName ([System.IO.Path]::GetFileName($staleBackup)) $script:BackupDirPrefix)) {
            if ($RequireCleanJournalTemps) {
                throw (New-Object System.InvalidOperationException("Refusing fresh installation with backup directory present: $staleBackup"))
            }
            continue
        }
        if ([System.IO.Directory]::GetFileSystemEntries($staleBackup).Length -eq 0) {
            [System.IO.Directory]::Delete($staleBackup, $false)
            if (Test-EntryExists $staleBackup) {
                throw (New-Object System.IO.IOException("Unable to remove empty stale upgrade backup directory: $staleBackup"))
            }
        } elseif ($RequireCleanJournalTemps) {
            throw (New-Object System.InvalidOperationException("Refusing fresh installation with non-empty backup directory present: $staleBackup"))
        }
    }
    Assert-UpgradeControlEntriesWellFormed $InstallDir $null $false $false
    foreach ($remainingPath in [System.IO.Directory]::GetFileSystemEntries($InstallDir)) {
        $remainingName = [System.IO.Path]::GetFileName($remainingPath)
        if (
            (Test-TokenPrefixedDirName $remainingName $script:StageDirPrefix) -or
            (Test-TokenPrefixedDirName $remainingName $script:QuarantineDirPrefix) -or
            ($RequireCleanJournalTemps -and (
                (Test-JournalTempFileName $remainingName) -or
                $remainingName.StartsWith($script:BackupDirPrefix, [System.StringComparison]::OrdinalIgnoreCase)
            ))
        ) {
            throw (New-Object System.IO.IOException("Stale upgrade control artifact '$remainingName' remains in installation directory: $InstallDir"))
        }
    }
}

function Assert-FreshDestinationCleanForJournal([string]$InstallDir, [string]$ActiveStageDirName, [string]$ActiveBackupDirName) {
    $rootAttrs = Get-EntryAttributesOrNull $InstallDir
    if ($null -eq $rootAttrs -or ($rootAttrs -band [System.IO.FileAttributes]::Directory) -eq 0 -or ($rootAttrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Fresh installation destination is missing or is a symlink/junction: $InstallDir"
    }
    foreach ($entryPath in [System.IO.Directory]::GetFileSystemEntries($InstallDir)) {
        $name = [System.IO.Path]::GetFileName($entryPath)
        $eEx = $false
        $eDir = $false
        if (-not (Test-NonReparseEntryPresence $entryPath ([ref]$eEx) ([ref]$eDir))) {
            throw "Refusing fresh install journal publication because destination contains a symlink or reparse entry: $entryPath"
        }
        if (-not $eEx) { continue }
        if ($name -ieq $script:LockFileName -or $name -ieq $script:JournalFileName) {
            if ($eDir) {
                throw "Refusing fresh install journal publication because control file path is a directory: $entryPath"
            }
        } elseif ($name -ieq $ActiveStageDirName) {
            if (-not $eDir) {
                throw "Refusing fresh install journal publication because active staging path is not a directory: $entryPath"
            }
        } elseif ($name -ieq $ActiveBackupDirName) {
            if (-not $eDir -or [System.IO.Directory]::GetFileSystemEntries($entryPath).Length -ne 0) {
                throw "Refusing fresh install journal publication because active fresh backup directory is non-empty or not a directory: $entryPath"
            }
        } else {
            throw "Refusing fresh install journal publication with unexpected entry '$name' in destination: $InstallDir"
        }
    }
}

function Test-NonReparseEntryPresence([string]$TargetPath, [ref]$Exists, [ref]$IsDirectory) {
    $Exists.Value = $false
    $IsDirectory.Value = $false
    $attrs = Get-EntryAttributesOrNull $TargetPath
    if ($null -eq $attrs) { return $true }
    if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
    $Exists.Value = $true
    $IsDirectory.Value = (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0)
    return $true
}

function Get-FirstRelativeSegment([string]$RelativePath) {
    $idx = $RelativePath.IndexOfAny([char[]]@('/', '\\'))
    if ($idx -ge 0) { return $RelativePath.Substring(0, $idx) }
    return $RelativePath
}

function Test-TransientOnlyFreshInstallState([string]$InstallDir) {
    $rootAttrs = Get-EntryAttributesOrNull $InstallDir
    if ($null -eq $rootAttrs -or ($rootAttrs -band [System.IO.FileAttributes]::Directory) -eq 0 -or ($rootAttrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        return $false
    }
    $entries = [System.IO.Directory]::GetFileSystemEntries($InstallDir)
    if ($entries.Length -eq 0) { return $false }

    foreach ($entryPath in $entries) {
        $name = [System.IO.Path]::GetFileName($entryPath)
        $exists = $false
        $isDir = $false
        if (-not (Test-NonReparseEntryPresence $entryPath ([ref]$exists) ([ref]$isDir))) {
            return $false
        }
        if ($name -ieq $script:LockFileName -or (Test-JournalTempFileName $name)) {
            if ($isDir) { return $false }
        } elseif (Test-TokenPrefixedDirName $name $script:StageDirPrefix) {
            if (-not $isDir) { return $false }
        } elseif (Test-TokenPrefixedDirName $name $script:BackupDirPrefix) {
            if (-not $isDir -or [System.IO.Directory]::GetFileSystemEntries($entryPath).Length -ne 0) {
                return $false
            }
        } else {
            return $false
        }
    }
    return $true
}

function Test-UniquePayloadNameArray([string[]]$Names, [ref]$UniqueSet, [ref]$InvalidReason, [bool]$RequirePrefixDisjoint = $true) {
    $setOut = $null
    $errOut = $null
    $ok = [JoyMedia.SetupWin32Path]::TryValidateUniquePayloadPaths($Names, $RequirePrefixDisjoint, [ref]$setOut, [ref]$errOut)
    $UniqueSet.Value = $setOut
    $InvalidReason.Value = $errOut
    return $ok
}

function Test-SafeRelativeEntryExists([string]$RootDir, [string]$RelativePath) {
    $ex = $false
    $isDir = $false
    if (-not ([JoyMedia.SetupWin32Path]::TryGetSafeRelativeEntryPresence($RootDir, $RelativePath, [ref]$ex, [ref]$isDir))) {
        throw (New-Object System.InvalidOperationException("Unsafe reparse or non-directory ancestor encountered for '$RelativePath' under: $RootDir"))
    }
    return $ex
}

function Assert-NoReparsePointsRecursive([string]$DirectoryPath, [bool]$SkipReservedControlEntries) {
    foreach ($entry in [System.IO.Directory]::GetFileSystemEntries($DirectoryPath)) {
        $name = [System.IO.Path]::GetFileName($entry)
        if ($SkipReservedControlEntries -and (Test-ReservedUpgradeControlName $name)) { continue }
        $attrs = [System.IO.File]::GetAttributes($entry)
        if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refusing payload entry with symlink or junction attributes: $entry"
        }
        if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
            Assert-NoReparsePointsRecursive $entry $false
        }
    }
}

function Assert-ValidJoyPayloadDirectory([string]$RootDir, [string]$ContextLabel, [bool]$StrictPayloadClosure, [bool]$AllowRootInstallerScripts) {
    $rootAttrs = Get-EntryAttributesOrNull $RootDir
    if ($null -eq $rootAttrs -or ($rootAttrs -band [System.IO.FileAttributes]::Directory) -eq 0 -or ($rootAttrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "$ContextLabel is missing or is a symlink/junction: $RootDir"
    }
    Assert-NoReparsePointsRecursive $RootDir (-not $StrictPayloadClosure)
    foreach ($reqRel in $script:RequiredPayloadFiles) {
        if (-not (Test-RegularNonReparseRelativeFile $RootDir $reqRel $true)) {
            throw "$ContextLabel is incomplete (missing, empty, or unsafe required file '$reqRel'): $RootDir"
        }
    }
    [JoyMedia.SetupWin32Path]::VerifyHostCapabilitiesManifest(
        $RootDir,
        $ContextLabel,
        [string[]]$script:RequiredPayloadFiles,
        $StrictPayloadClosure,
        $AllowRootInstallerScripts
    )
}

function Test-ValidatedUpgradeJournal([string]$InstallDir, [ref]$ValidatedJournal, [ref]$FailureReason) {
    $ValidatedJournal.Value = $null
    $FailureReason.Value = $null

    if (-not (Test-RegularNonReparseRelativeFile $InstallDir $script:JournalFileName $true)) {
        $FailureReason.Value = 'journal entry is missing, empty, or unsafe'
        return $false
    }

    $parsed = $null
    try {
        $journalPath = [System.IO.Path]::Combine($InstallDir, $script:JournalFileName)
        $raw = [System.IO.File]::ReadAllText($journalPath, [System.Text.Encoding]::UTF8)
        $parsed = [JoyMedia.SetupWin32Path]::ParseUpgradeJournalOrNull($raw)
    } catch {
        $FailureReason.Value = "unable to read journal: $($_.Exception.Message)"
        return $false
    }
    if ($null -eq $parsed) {
        $FailureReason.Value = 'journal JSON failed strict schema parsing'
        return $false
    }
    if ($parsed.SchemaVersion -ne 1) {
        $FailureReason.Value = 'unsupported journal schemaVersion'
        return $false
    }
    if ([string]$parsed.Product -cne 'joy-media') {
        $FailureReason.Value = 'unexpected journal product'
        return $false
    }
    $isFresh = ([string]$parsed.Mode -ceq 'fresh')
    $isUpgrade = ([string]$parsed.Mode -ceq 'upgrade')
    if (-not $isFresh -and -not $isUpgrade) {
        $FailureReason.Value = 'invalid journal mode'
        return $false
    }
    $isStaging = ([string]$parsed.Phase -ceq 'staging')
    $isSwapping = ([string]$parsed.Phase -ceq 'swapping')
    $isCommitted = ([string]$parsed.Phase -ceq 'committed')
    if (-not $isStaging -and -not $isSwapping -and -not $isCommitted) {
        $FailureReason.Value = 'invalid journal phase'
        return $false
    }
    if (-not (Test-LowerHex32 $parsed.Token)) {
        $FailureReason.Value = 'invalid journal token'
        return $false
    }
    if ([string]$parsed.StageDir -cne ($script:StageDirPrefix + $parsed.Token)) {
        $FailureReason.Value = 'stageDir does not match token'
        return $false
    }
    if ([string]$parsed.BackupDir -cne ($script:BackupDirPrefix + $parsed.Token)) {
        $FailureReason.Value = 'backupDir does not match token'
        return $false
    }

    $stageSet = $null
    $replaceSet = $null
    $preExistingSet = $null
    $listErr = $null
    if (-not (Test-UniquePayloadNameArray $parsed.StageEntries ([ref]$stageSet) ([ref]$listErr) $true)) {
        $FailureReason.Value = "stageEntries invalid: $listErr"
        return $false
    }
    if (-not (Test-UniquePayloadNameArray $parsed.ReplaceNames ([ref]$replaceSet) ([ref]$listErr) $false)) {
        $FailureReason.Value = "replaceNames invalid: $listErr"
        return $false
    }
    if (-not (Test-UniquePayloadNameArray $parsed.PreExistingNames ([ref]$preExistingSet) ([ref]$listErr) $true)) {
        $FailureReason.Value = "preExistingNames invalid: $listErr"
        return $false
    }

    if ($isFresh -and $parsed.PreExistingNames.Length -ne 0) {
        $FailureReason.Value = 'fresh journal must have empty preExistingNames'
        return $false
    }

    $managedSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($m in $script:ManagedReplaceDefaults) { [void]$managedSet.Add($m) }

    if ($null -eq $parsed.StageDigests) {
        $FailureReason.Value = 'stageDigests map is missing'
        return $false
    }

    if ($isStaging) {
        if (-not $isFresh -or $parsed.StageEntries.Length -ne 0 -or $parsed.StageDigests.Count -ne 0 -or $parsed.ReplaceNames.Length -ne 0 -or $parsed.PreExistingNames.Length -ne 0) {
            $FailureReason.Value = 'staging journal is only valid for empty fresh staging state'
            return $false
        }
    } else {
        if ($parsed.StageEntries.Length -eq 0 -or $parsed.ReplaceNames.Length -eq 0) {
            $FailureReason.Value = 'non-staging journal must declare non-empty stageEntries and replaceNames'
            return $false
        }
        if ($parsed.StageDigests.Count -ne $parsed.StageEntries.Length) {
            $FailureReason.Value = 'stageDigests count does not match stageEntries'
            return $false
        }
        foreach ($sEntry in $parsed.StageEntries) {
            if (-not $parsed.StageDigests.ContainsKey($sEntry) -or -not ([JoyMedia.SetupWin32Path]::IsValidEntryFingerprintFormat($parsed.StageDigests[$sEntry]))) {
                $FailureReason.Value = "stageDigests missing or malformed digest for '$sEntry'"
                return $false
            }
        }
        if ($isUpgrade -and $parsed.PreExistingNames.Length -eq 0) {
            $FailureReason.Value = 'upgrade journal must declare non-empty preExistingNames'
            return $false
        }
        foreach ($sName in $parsed.StageEntries) {
            if (-not $replaceSet.Contains($sName)) {
                $FailureReason.Value = 'stageEntries must be a subset of replaceNames'
                return $false
            }
        }
        foreach ($pName in $parsed.PreExistingNames) {
            if (-not $replaceSet.Contains($pName)) {
                $FailureReason.Value = 'preExistingNames must be a subset of replaceNames'
                return $false
            }
        }
        foreach ($rName in $parsed.ReplaceNames) {
            if (-not $stageSet.Contains($rName) -and -not $preExistingSet.Contains($rName) -and -not $managedSet.Contains($rName)) {
                $FailureReason.Value = "replaceNames entry '$rName' is outside preExistingNames, ManagedReplaceDefaults, and stageEntries"
                return $false
            }
        }
    }

    $stagePath = [System.IO.Path]::Combine($InstallDir, $parsed.StageDir)
    $backupPath = [System.IO.Path]::Combine($InstallDir, $parsed.BackupDir)
    $stageExists = $false
    $stageIsDir = $false
    if (-not (Test-NonReparseEntryPresence $stagePath ([ref]$stageExists) ([ref]$stageIsDir)) -or ($stageExists -and -not $stageIsDir)) {
        $FailureReason.Value = 'stageDir is not a regular non-reparse directory'
        return $false
    }
    $backupExists = $false
    $backupIsDir = $false
    if (-not (Test-NonReparseEntryPresence $backupPath ([ref]$backupExists) ([ref]$backupIsDir)) -or ($backupExists -and -not $backupIsDir)) {
        $FailureReason.Value = 'backupDir is not a regular non-reparse directory'
        return $false
    }

    $controlErr = [JoyMedia.SetupWin32Path]::ValidateInstallControlEntriesOrError(
        $InstallDir,
        $parsed.StageDir,
        $false,
        $true
    )
    if ($null -ne $controlErr) {
        $FailureReason.Value = $controlErr
        return $false
    }

    if ($isCommitted) {
        try {
            Assert-ValidJoyPayloadDirectory $InstallDir 'Committed JOY Media directory' $false $false
        } catch {
            $FailureReason.Value = "committed installation failed payload validation: $($_.Exception.Message)"
            return $false
        }
        if ($backupExists) {
            $bakTreeErr = [JoyMedia.SetupWin32Path]::ValidateBackupTreeClosureOrError($backupPath, [string[]]$parsed.PreExistingNames, $isFresh)
            if ($null -ne $bakTreeErr) {
                $FailureReason.Value = $bakTreeErr
                return $false
            }
        }
        if ($stageExists) {
            $stgTreeErr = [JoyMedia.SetupWin32Path]::ValidateStageCommittedTreeOrError($stagePath, [string[]]$parsed.StageEntries)
            if ($null -ne $stgTreeErr) {
                $FailureReason.Value = $stgTreeErr
                return $false
            }
        }
        $ValidatedJournal.Value = $parsed
        return $true
    }

    if ($isFresh -and $isStaging) {
        if ($backupExists -and [System.IO.Directory]::GetFileSystemEntries($backupPath).Length -ne 0) {
            $FailureReason.Value = 'fresh staging journal cannot have non-empty backupDir'
            return $false
        }
        foreach ($entryPath in [System.IO.Directory]::GetFileSystemEntries($InstallDir)) {
            $name = [System.IO.Path]::GetFileName($entryPath)
            $eEx = $false; $eDir = $false
            if (-not (Test-NonReparseEntryPresence $entryPath ([ref]$eEx) ([ref]$eDir))) {
                $FailureReason.Value = 'reparse entry present in fresh staging directory'
                return $false
            }
            if ($name -ieq $script:LockFileName -or $name -ieq $script:JournalFileName -or (Test-JournalTempFileName $name)) {
                if ($eDir) {
                    $FailureReason.Value = 'control file is a directory'
                    return $false
                }
            } elseif ($name -ieq $parsed.StageDir) {
                if (-not $eDir) {
                    $FailureReason.Value = 'stage entry is not a directory'
                    return $false
                }
            } elseif ($name -ieq $parsed.BackupDir) {
                if (-not $eDir -or [System.IO.Directory]::GetFileSystemEntries($entryPath).Length -ne 0) {
                    $FailureReason.Value = 'fresh backup entry is non-empty or not a directory'
                    return $false
                }
            } else {
                $FailureReason.Value = "non-transient entry '$name' present alongside fresh staging journal"
                return $false
            }
        }
        $ValidatedJournal.Value = $parsed
        return $true
    }

    if ($isFresh -and $isSwapping) {
        if ($backupExists -and [System.IO.Directory]::GetFileSystemEntries($backupPath).Length -ne 0) {
            $FailureReason.Value = 'fresh swapping journal cannot have non-empty backupDir'
            return $false
        }
        $freshTreeErr = [JoyMedia.SetupWin32Path]::ValidateFreshSwappingInstallTreeOrError($InstallDir, $parsed)
        if ($null -ne $freshTreeErr) {
            $FailureReason.Value = $freshTreeErr
            return $false
        }
        $swapErr = [JoyMedia.SetupWin32Path]::ValidateSwappingStageEvidenceOrError(
            $InstallDir,
            $stagePath,
            $backupPath,
            $parsed,
            [string[]]$script:RequiredPayloadFiles,
            $true
        )
        if ($null -ne $swapErr) {
            $FailureReason.Value = $swapErr
            return $false
        }
        if (-not ([JoyMedia.SetupWin32Path]::HasPositiveJoyInstallationEvidenceAcrossRoots($InstallDir, $stagePath, [string[]]$parsed.StageEntries))) {
            $FailureReason.Value = 'fresh swapping state lacks verified positive JOY payload evidence'
            return $false
        }
        $ValidatedJournal.Value = $parsed
        return $true
    }

    # mode == 'upgrade' && phase == 'swapping'
    if (-not $backupExists) {
        $FailureReason.Value = 'upgrade swapping journal requires existing backupDir'
        return $false
    }
    $bakSwapTreeErr = [JoyMedia.SetupWin32Path]::ValidateBackupTreeClosureOrError($backupPath, [string[]]$parsed.PreExistingNames, $false)
    if ($null -ne $bakSwapTreeErr) {
        $FailureReason.Value = $bakSwapTreeErr
        return $false
    }

    foreach ($preName in $parsed.PreExistingNames) {
        $inBackup = $false; $inBackupDir = $false
        $inInstall = $false; $inInstallDir = $false
        if (-not ([JoyMedia.SetupWin32Path]::TryGetSafeRelativeEntryPresence($backupPath, $preName, [ref]$inBackup, [ref]$inBackupDir)) -or
            -not ([JoyMedia.SetupWin32Path]::TryGetSafeRelativeEntryPresence($InstallDir, $preName, [ref]$inInstall, [ref]$inInstallDir))) {
            $FailureReason.Value = "reparse entry for preExistingNames item '$preName'"
            return $false
        }
        if (-not $inBackup -and -not $inInstall) {
            $FailureReason.Value = "preExistingNames entry '$preName' is missing from both installDir and backupDir"
            return $false
        }
        if (-not $stageSet.Contains($preName) -and $inBackup -and $inInstall) {
            $FailureReason.Value = "non-staged preExistingNames entry '$preName' cannot exist in both backupDir and installDir"
            return $false
        }
    }

    $swapErr = [JoyMedia.SetupWin32Path]::ValidateSwappingStageEvidenceOrError(
        $InstallDir,
        $stagePath,
        $backupPath,
        $parsed,
        [string[]]$script:RequiredPayloadFiles,
        $false
    )
    if ($null -ne $swapErr) {
        $FailureReason.Value = $swapErr
        return $false
    }

    if (-not ([JoyMedia.SetupWin32Path]::HasPositiveJoyInstallationEvidenceAcrossRoots($backupPath, $InstallDir, [string[]]$parsed.PreExistingNames))) {
        $FailureReason.Value = 'upgrade journal lacks verified positive JOY installation evidence in backupDir/installDir'
        return $false
    }

    foreach ($repName in $parsed.ReplaceNames) {
        $liveExists = $false; $liveIsDir = $false
        if (-not ([JoyMedia.SetupWin32Path]::TryGetSafeRelativeEntryPresence($InstallDir, $repName, [ref]$liveExists, [ref]$liveIsDir))) {
            $FailureReason.Value = "reparse entry in installDir for '$repName'"
            return $false
        }
        if (-not $preExistingSet.Contains($repName) -and -not $stageSet.Contains($repName) -and $liveExists) {
            $FailureReason.Value = "replaceNames entry '$repName' exists in installDir without stage or pre-existing ownership"
            return $false
        }
    }

    $ValidatedJournal.Value = $parsed
    return $true
}

function Test-HasJoyInstallationMarker([string]$InstallDir) {
    $journalPath = [System.IO.Path]::Combine($InstallDir, $script:JournalFileName)
    if (Test-EntryExists $journalPath) {
        $validated = $null
        $reason = $null
        return (Test-ValidatedUpgradeJournal $InstallDir ([ref]$validated) ([ref]$reason))
    }
    if (-not (Test-HasPositiveJoyInstallationEvidence $InstallDir) -and -not (Test-TransientOnlyFreshInstallState $InstallDir)) {
        return $false
    }
    return ($null -eq ([JoyMedia.SetupWin32Path]::ValidateInstallControlEntriesOrError($InstallDir, $null, $true, $false)))
}

function Assert-ExistingDirectoryAdmissible([string]$InstallDir) {
    $existingEntries = [System.IO.Directory]::GetFileSystemEntries($InstallDir)
    if ($existingEntries.Length -eq 0) { return }

    $journalPath = [System.IO.Path]::Combine($InstallDir, $script:JournalFileName)
    if (Test-EntryExists $journalPath) {
        $validated = $null
        $reason = $null
        if (-not (Test-ValidatedUpgradeJournal $InstallDir ([ref]$validated) ([ref]$reason))) {
            throw "Refusing to modify directory with invalid JOY upgrade journal ($reason): $journalPath"
        }
        return
    }

    if ((Test-HasPositiveJoyInstallationEvidence $InstallDir) -or (Test-TransientOnlyFreshInstallState $InstallDir)) {
        Assert-UpgradeControlEntriesWellFormed $InstallDir $null $true $false
        return
    }
    throw "Refusing to overwrite non-empty directory that is not an existing JOY Media installation: $InstallDir"
}

function Assert-ExistingLockFileNotHeld([string]$LockPath, [string]$InstallDir) {
    $attrs = Get-EntryAttributesOrNull $LockPath
    if ($null -eq $attrs) { return }
    if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0 -or ($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
        throw "Refusing to modify installation directory with unsafe lock entry: $LockPath"
    }
    $probe = $null
    try {
        $probe = New-Object System.IO.FileStream($LockPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    } catch [System.IO.IOException] {
        throw "Another JOY Media installer is already modifying the installation directory: $InstallDir"
    } catch [System.UnauthorizedAccessException] {
        throw "Another JOY Media installer is already modifying the installation directory: $InstallDir"
    } finally {
        if ($null -ne $probe) { $probe.Dispose() }
    }
}

function Open-DirectoryLockFile([string]$LockPath, [string]$InstallDir) {
    $attrs = Get-EntryAttributesOrNull $LockPath
    if ($null -ne $attrs) {
        if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0 -or ($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
            throw "Refusing to open unsafe installer lock entry: $LockPath"
        }
    }
    try {
        return (New-Object System.IO.FileStream($LockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None))
    } catch [System.IO.IOException] {
        throw "Another JOY Media installer is already modifying the installation directory: $InstallDir"
    } catch [System.UnauthorizedAccessException] {
        throw "Another JOY Media installer is already modifying the installation directory: $InstallDir"
    }
}

function Complete-CommittedUpgradeRetirement(
    [string]$InstallDir,
    [string]$StagePath,
    [string]$BackupPath,
    [string]$JournalPath,
    [string[]]$StageEntries,
    [string[]]$BackupEntries
) {
    $firstErr = $null
    try {
        if (Test-EntryExists $StagePath) {
            [JoyMedia.SetupWin32Path]::RetireStageDirectoryScoped($StagePath, $StageEntries)
        }
    } catch {
        $firstErr = $_.Exception
    }
    try {
        if (Test-EntryExists $BackupPath) {
            [JoyMedia.SetupWin32Path]::RetireCommittedBackupDirectoryScoped($BackupPath, $BackupEntries)
        }
    } catch {
        if ($null -eq $firstErr) {
            $firstErr = $_.Exception
        }
    }
    try {
        Clear-JournalTempFiles $InstallDir $true
    } catch {
        if ($null -eq $firstErr) {
            $firstErr = $_.Exception
        }
    }

    if ($null -ne $firstErr) {
        throw "Unable to retire committed upgrade artifacts; keeping committed journal for retry: $($firstErr.Message)"
    }
    if (
        [System.IO.Directory]::Exists($StagePath) -or
        [System.IO.File]::Exists($StagePath) -or
        [System.IO.Directory]::Exists($BackupPath) -or
        [System.IO.File]::Exists($BackupPath) -or
        (Test-EntryExists $StagePath) -or
        (Test-EntryExists $BackupPath) -or
        (Test-HasRemainingJournalTempFiles $InstallDir)
    ) {
        throw "Committed upgrade artifacts still exist after retirement; keeping committed journal for retry."
    }

    if (Test-EntryExists $JournalPath) {
        Remove-RegularNonReparseFileIfExists $JournalPath
    }
    if (Test-EntryExists $JournalPath) {
        throw "Unable to delete retired upgrade journal: $JournalPath"
    }
}

function Invoke-RecoverInterruptedUpgrade([string]$InstallDir) {
    $journalPath = [System.IO.Path]::Combine($InstallDir, $script:JournalFileName)
    if (-not (Test-EntryExists $journalPath)) {
        if (Test-TransientOnlyFreshInstallState $InstallDir) {
            Clear-StaleUpgradeArtifacts $InstallDir $true
        }
        return
    }

    $journal = $null
    $reason = $null
    if (-not (Test-ValidatedUpgradeJournal $InstallDir ([ref]$journal) ([ref]$reason))) {
        throw "Refusing to modify directory with invalid JOY upgrade journal ($reason): $journalPath"
    }

    $stagePath = [System.IO.Path]::Combine($InstallDir, $journal.StageDir)
    $backupPath = [System.IO.Path]::Combine($InstallDir, $journal.BackupDir)

    if ([string]$journal.Phase -ceq 'committed') {
        Complete-CommittedUpgradeRetirement $InstallDir $stagePath $backupPath $journalPath ([string[]]$journal.StageEntries) ([string[]]$journal.PreExistingNames)
        return
    }

    if ([string]$journal.Mode -ceq 'fresh') {
        if ([string]$journal.Phase -ceq 'swapping') {
            for ($idx = $journal.StageEntries.Length - 1; $idx -ge 0; $idx--) {
                $sName = $journal.StageEntries[$idx]
                if (Test-SafeRelativeEntryExists $InstallDir $sName) {
                    $liveEntry = [JoyMedia.SetupWin32Path]::CombineSafeRelativePath($InstallDir, $sName)
                    [System.IO.Directory]::CreateDirectory($stagePath) | Out-Null
                    [JoyMedia.SetupWin32Path]::EnsureSafeParentDirectories($stagePath, $sName)
                    $stageTarget = [JoyMedia.SetupWin32Path]::CombineSafeRelativePath($stagePath, $sName)
                    if (-not (Test-SafeRelativeEntryExists $stagePath $sName)) {
                        Move-InstallEntry $liveEntry $stageTarget
                    } else {
                        [void]([JoyMedia.SetupWin32Path]::RemoveRegularNonReparseRelativeFileIfPresent($InstallDir, $sName))
                    }
                    if (-not (Test-SafeRelativeEntryExists $InstallDir $sName)) {
                        [JoyMedia.SetupWin32Path]::ClearStageMoveIntent($stagePath, $sName)
                    }
                }
            }
            [JoyMedia.SetupWin32Path]::PruneEmptyAncestorDirectories($InstallDir, [string[]]$journal.StageEntries)
            foreach ($sName in $journal.StageEntries) {
                if (Test-SafeRelativeEntryExists $InstallDir $sName) {
                    throw "Interrupted fresh install recovery could not remove staged entry '$sName' from: $InstallDir"
                }
            }
        }
        Remove-RegularNonReparseFileIfExists $journalPath
        if (Test-EntryExists $journalPath) {
            throw "Unable to delete recovered fresh install journal: $journalPath"
        }
        if ([System.IO.Directory]::Exists($stagePath)) {
            if ([string]$journal.Phase -ceq 'swapping') {
                [JoyMedia.SetupWin32Path]::RetireStageDirectoryScoped($stagePath, [string[]]$journal.StageEntries)
            } else {
                Remove-SafeDirectoryRecursive $stagePath
            }
        }
        if ([System.IO.Directory]::Exists($backupPath)) {
            [System.IO.Directory]::Delete($backupPath, $false)
        }
        Clear-StaleUpgradeArtifacts $InstallDir $true
        return
    }

    # Validated mode == 'upgrade' && phase == 'swapping'
    $preExistingSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($p in $journal.PreExistingNames) { [void]$preExistingSet.Add($p) }

    # Phase 1: Remove/evacuate incomingNames from $InstallDir in reverse order ONLY IF
    # $StagePath/<rel> no longer exists OR $BackupPath/<rel> already exists OR <rel> is not in backupNames.
    for ($idx = $journal.StageEntries.Length - 1; $idx -ge 0; $idx--) {
        $sName = $journal.StageEntries[$idx]
        if (-not (Test-SafeRelativeEntryExists $InstallDir $sName)) { continue }
        $inStage = Test-SafeRelativeEntryExists $stagePath $sName
        $inBackup = Test-SafeRelativeEntryExists $backupPath $sName
        if ((-not $inStage) -or $inBackup -or (-not $preExistingSet.Contains($sName))) {
            $liveEntry = [JoyMedia.SetupWin32Path]::CombineSafeRelativePath($InstallDir, $sName)
            [System.IO.Directory]::CreateDirectory($stagePath) | Out-Null
            if (-not $inStage) {
                [JoyMedia.SetupWin32Path]::EnsureSafeParentDirectories($stagePath, $sName)
                Move-InstallEntry $liveEntry ([JoyMedia.SetupWin32Path]::CombineSafeRelativePath($stagePath, $sName))
            } else {
                [void]([JoyMedia.SetupWin32Path]::RemoveRegularNonReparseRelativeFileIfPresent($InstallDir, $sName))
            }
            if (-not (Test-SafeRelativeEntryExists $InstallDir $sName)) {
                [JoyMedia.SetupWin32Path]::ClearStageMoveIntent($stagePath, $sName)
            }
        }
    }
    [JoyMedia.SetupWin32Path]::PruneEmptyAncestorDirectories($InstallDir, [string[]]$journal.StageEntries)

    foreach ($sName in $journal.StageEntries) {
        $inStage = Test-SafeRelativeEntryExists $stagePath $sName
        $inBackup = Test-SafeRelativeEntryExists $backupPath $sName
        if (((-not $inStage) -or $inBackup -or (-not $preExistingSet.Contains($sName))) -and (Test-SafeRelativeEntryExists $InstallDir $sName)) {
            throw "Interrupted upgrade recovery could not evacuate staged entry '$sName' from: $InstallDir"
        }
    }

    # Phase 2: Restore backupNames from $BackupPath/<rel> to $InstallDir/<rel> in reverse order.
    for ($idx = $journal.PreExistingNames.Length - 1; $idx -ge 0; $idx--) {
        $preName = $journal.PreExistingNames[$idx]
        if (-not (Test-SafeRelativeEntryExists $backupPath $preName)) { continue }
        [JoyMedia.SetupWin32Path]::EnsureSafeParentDirectories($InstallDir, $preName)
        Move-InstallEntry ([JoyMedia.SetupWin32Path]::CombineSafeRelativePath($backupPath, $preName)) ([JoyMedia.SetupWin32Path]::CombineSafeRelativePath($InstallDir, $preName))
    }
    [JoyMedia.SetupWin32Path]::PruneEmptyAncestorDirectories($backupPath, [string[]]$journal.PreExistingNames)

    if ([System.IO.Directory]::Exists($backupPath) -and [System.IO.Directory]::GetFileSystemEntries($backupPath).Length -gt 0) {
        throw "Interrupted upgrade recovery left un-restored entries in: $backupPath"
    }
    foreach ($expectedName in $journal.PreExistingNames) {
        if (-not (Test-SafeRelativeEntryExists $InstallDir $expectedName)) {
            throw "Interrupted upgrade recovery could not verify restored entry '$expectedName' in: $InstallDir"
        }
    }
    if (-not (Test-HasPositiveJoyInstallationEvidence $InstallDir)) {
        throw "Interrupted upgrade recovery could not verify positive JOY installation evidence in: $InstallDir"
    }

    Remove-RegularNonReparseFileIfExists $journalPath
    if (Test-EntryExists $journalPath) {
        throw "Unable to delete recovered upgrade journal: $journalPath"
    }
    if ([System.IO.Directory]::Exists($stagePath)) {
        [JoyMedia.SetupWin32Path]::RetireStageDirectoryScoped($stagePath, [string[]]$journal.StageEntries)
    }
    if ([System.IO.Directory]::Exists($backupPath)) {
        [System.IO.Directory]::Delete($backupPath, $false)
    }
    Clear-JournalTempFiles $InstallDir
}

$sourceProvider = $null
$sourceDrive = $null
$installProvider = $null
$installDrive = $null
$resolvedSource = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($PSScriptRoot, [ref]$sourceProvider, [ref]$sourceDrive).TrimEnd('\\', '/')
$resolvedInstallRaw = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallPath, [ref]$installProvider, [ref]$installDrive)
if ($null -eq $sourceProvider -or $sourceProvider.Name -ne 'FileSystem' -or $null -eq $installProvider -or $installProvider.Name -ne 'FileSystem') {
    throw "Installer paths must resolve to local FileSystem directories ($PSScriptRoot -> $InstallPath)."
}
if (-not [System.IO.Directory]::Exists($resolvedSource)) {
    throw "Installer source directory does not exist: $resolvedSource"
}
$canonicalSource = [JoyMedia.SetupWin32Path]::ResolveExistingFinalPath($resolvedSource).TrimEnd('\\', '/')

$rawRoot = [System.IO.Path]::GetPathRoot($resolvedInstallRaw)
if ([string]::IsNullOrWhiteSpace($rawRoot) -or $resolvedInstallRaw.TrimEnd('\\', '/') -match '^[a-zA-Z]:$' -or $resolvedInstallRaw.TrimEnd('\\', '/') -ieq $rawRoot.TrimEnd('\\', '/')) {
    throw "Refusing to install JOY Media directly into filesystem root: $resolvedInstallRaw"
}
$resolvedInstall = $resolvedInstallRaw.TrimEnd('\\', '/')
$canonicalInstall = Resolve-CanonicalInstallDestination $resolvedInstall $resolvedSource $canonicalSource

$mutexName = Get-InstallerMutexName $canonicalInstall
$installerMutex = New-Object System.Threading.Mutex($false, $mutexName)
$mutexOwned = $false
$lockStream = $null
$lockFilePath = [System.IO.Path]::Combine($resolvedInstall, $script:LockFileName)
$createdInstallDir = $false
$installCommitted = $false

try {
    try {
        $mutexOwned = $installerMutex.WaitOne(2000, $false)
    } catch [System.Threading.AbandonedMutexException] {
        $mutexOwned = $true
    }
    if (-not $mutexOwned) {
        throw "Another JOY Media installer is already modifying the installation directory: $resolvedInstall"
    }

    # Re-verify destination ancestry and overlap checks while holding the per-target mutex.
    $canonicalInstall = Resolve-CanonicalInstallDestination $resolvedInstall $resolvedSource $canonicalSource
    $lockFilePath = [System.IO.Path]::Combine($resolvedInstall, $script:LockFileName)

    if ([System.IO.Directory]::Exists($resolvedInstall)) {
        foreach ($topEntry in [System.IO.Directory]::GetFileSystemEntries($resolvedInstall)) {
            $topName = [System.IO.Path]::GetFileName($topEntry)
            if ($topName.StartsWith('.joy-uninstall', [System.StringComparison]::OrdinalIgnoreCase)) {
                throw "Refusing to install or upgrade JOY Media while a pending uninstall journal is present in '$resolvedInstall'; finish the pending uninstall first."
            }
        }
        Assert-ExistingLockFileNotHeld $lockFilePath $resolvedInstall
        Assert-ExistingDirectoryAdmissible $resolvedInstall
        $lockStream = Open-DirectoryLockFile $lockFilePath $resolvedInstall
        Invoke-RecoverInterruptedUpgrade $resolvedInstall
    }

    # Validate complete required runtime payload upfront on source before creating/staging into target.
    Assert-ValidJoyPayloadDirectory $resolvedSource 'Installer source directory' $true $true
    $payloadEntries = @(
        Get-ChildItem -LiteralPath $resolvedSource -Force | Where-Object {
            $_.Name -notin @('Setup-JoyMedia.ps1', 'install.cmd')
        }
    )
    if ($payloadEntries.Count -eq 0) {
        throw "No payload files found in installer source directory: $resolvedSource"
    }

    Write-Host "Installing JOY Media to: $resolvedInstall" -ForegroundColor Cyan

    if (-not [System.IO.Directory]::Exists($resolvedInstall)) {
        [System.IO.Directory]::CreateDirectory($resolvedInstall) | Out-Null
        $createdInstallDir = $true
        $lockStream = Open-DirectoryLockFile $lockFilePath $resolvedInstall
    } else {
        Clear-StaleUpgradeArtifacts $resolvedInstall (-not (Test-HasPositiveJoyInstallationEvidence $resolvedInstall))
    }

    $isFreshInstall = -not (Test-HasPositiveJoyInstallationEvidence $resolvedInstall)
    $installMode = if ($isFreshInstall) { 'fresh' } else { 'upgrade' }
    $swapToken = [guid]::NewGuid().ToString('N').ToLowerInvariant()
    $stageDirName = $script:StageDirPrefix + $swapToken
    $backupDirName = $script:BackupDirPrefix + $swapToken
    $stageDir = [System.IO.Path]::Combine($resolvedInstall, $stageDirName)
    $backupDir = [System.IO.Path]::Combine($resolvedInstall, $backupDirName)
    $journalPath = [System.IO.Path]::Combine($resolvedInstall, $script:JournalFileName)

    # 1. Stage payload and validate all required runtime files and host-capabilities.json digests before swap.
    try {
        if ($isFreshInstall) {
            Assert-FreshDestinationCleanForJournal $resolvedInstall $stageDirName $backupDirName
            $freshStagingJournal = [JoyMedia.SetupWin32Path]::SerializeUpgradeJournal(
                1,
                'joy-media',
                'fresh',
                'staging',
                $swapToken,
                $stageDirName,
                $backupDirName,
                [string[]]@(),
                [JoyMedia.SetupWin32Path]::CreateEmptyStageDigests(),
                [string[]]@(),
                [string[]]@()
            )
            [JoyMedia.SetupWin32Path]::PublishJournalAtomically($resolvedInstall, $freshStagingJournal)
            $selfCheckedStaging = $null
            $stagingParityErr = $null
            if (-not (Test-ValidatedUpgradeJournal $resolvedInstall ([ref]$selfCheckedStaging) ([ref]$stagingParityErr))) {
                throw (New-Object System.InvalidOperationException("Internal staging journal parity check failed: $stagingParityErr"))
            }
        }

        [System.IO.Directory]::CreateDirectory($stageDir) | Out-Null
        foreach ($entry in $payloadEntries) {
            Copy-Item -LiteralPath $entry.FullName -Destination ([System.IO.Path]::Combine($stageDir, $entry.Name)) -Recurse -Force
        }
        Assert-ValidJoyPayloadDirectory $stageDir 'Staged installer payload' $true $false
    } catch {
        if ([System.IO.Directory]::Exists($stageDir)) {
            try { Remove-SafeDirectoryRecursive $stageDir } catch { }
        }
        Clear-JournalTempFiles $resolvedInstall
        if ($isFreshInstall -and [System.IO.File]::Exists($journalPath)) {
            try { [System.IO.File]::Delete($journalPath) } catch { }
        }
        throw
    }

    # 2. Atomically journal the file-level swap plan, move existing owned files to backup, swap staged files in,
    # validate the installed payload, persist committed phase before scoped retirement, and roll back on failure.
    $stagedNames = New-Object 'System.Collections.Generic.List[string]'
    $replaceNames = New-Object 'System.Collections.Generic.List[string]'
    $preExistingNames = New-Object 'System.Collections.Generic.List[string]'
    $stageDigests = $null
    try {
        if ($isFreshInstall) {
            $verifiedStageRelFiles = [JoyMedia.SetupWin32Path]::CollectVerifiedStagedRelativeFiles(
                $stageDir,
                [string[]]$script:RequiredPayloadFiles
            )
            foreach ($relFile in $verifiedStageRelFiles) {
                $stagedNames.Add($relFile)
                $replaceNames.Add($relFile)
            }
        } else {
            $upgradePlan = [JoyMedia.SetupWin32Path]::ComputeUpgradeSwapPlan(
                $resolvedInstall,
                $stageDir,
                $stageDirName,
                [string[]]$script:RequiredPayloadFiles,
                [string[]]$script:OwnedRootMetadataAndShims,
                [string[]]$script:LegacyKnownOwnedFiles
            )
            foreach ($sRel in $upgradePlan.StageEntries) { $stagedNames.Add($sRel) }
            foreach ($pRel in $upgradePlan.PreExistingNames) { $preExistingNames.Add($pRel) }
            foreach ($rRel in $upgradePlan.ReplaceNames) { $replaceNames.Add($rRel) }
        }

        $stageDigests = [JoyMedia.SetupWin32Path]::ComputeAndPersistStageFingerprints($stageDir, $stagedNames.ToArray())
    } catch {
        if ([System.IO.Directory]::Exists($stageDir)) {
            try { Remove-SafeDirectoryRecursive $stageDir } catch { }
        }
        Clear-JournalTempFiles $resolvedInstall
        if ($isFreshInstall -and [System.IO.File]::Exists($journalPath)) {
            try { [System.IO.File]::Delete($journalPath) } catch { }
        }
        throw
    }

    $preExistingSwapSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($pRel in $preExistingNames) { [void]$preExistingSwapSet.Add($pRel) }
    $swappingJournalPublished = $false
    try {
        [System.IO.Directory]::CreateDirectory($backupDir) | Out-Null
        if ($isFreshInstall) {
            Assert-FreshDestinationCleanForJournal $resolvedInstall $stageDirName $backupDirName
        }
        $swappingJournalJson = [JoyMedia.SetupWin32Path]::SerializeUpgradeJournal(
            1,
            'joy-media',
            $installMode,
            'swapping',
            $swapToken,
            $stageDirName,
            $backupDirName,
            $stagedNames.ToArray(),
            $stageDigests,
            $replaceNames.ToArray(),
            $preExistingNames.ToArray()
        )
        [JoyMedia.SetupWin32Path]::PublishJournalAtomically($resolvedInstall, $swappingJournalJson)
        $swappingJournalPublished = $true

        $selfCheckedSwapping = $null
        $selfCheckError = $null
        if (-not (Test-ValidatedUpgradeJournal $resolvedInstall ([ref]$selfCheckedSwapping) ([ref]$selfCheckError))) {
            $swappingJournalPublished = $false
            try { Remove-RegularNonReparseFileIfExists $journalPath } catch { }
            Clear-JournalTempFiles $resolvedInstall
            try {
                if ([System.IO.Directory]::Exists($backupDir) -and [System.IO.Directory]::GetFileSystemEntries($backupDir).Length -eq 0) {
                    [System.IO.Directory]::Delete($backupDir, $false)
                }
            } catch { }
            try {
                if ([System.IO.Directory]::Exists($stageDir)) {
                    [JoyMedia.SetupWin32Path]::RetireStageDirectoryScoped($stageDir, $stagedNames.ToArray())
                }
            } catch { }
            throw (New-Object System.InvalidOperationException("Internal swap-plan parity check failed before live move: $selfCheckError"))
        }

        # Phase A: Move ONLY ownedPresentRelFiles to $backupDir/<rel> and prune empty non-reparse ancestor dirs.
        foreach ($rel in $preExistingNames) {
            if (Test-SafeRelativeEntryExists $resolvedInstall $rel) {
                [JoyMedia.SetupWin32Path]::EnsureSafeParentDirectories($backupDir, $rel)
                Move-InstallEntry ([JoyMedia.SetupWin32Path]::CombineSafeRelativePath($resolvedInstall, $rel)) ([JoyMedia.SetupWin32Path]::CombineSafeRelativePath($backupDir, $rel))
            }
        }
        if ($preExistingNames.Count -gt 0) {
            [JoyMedia.SetupWin32Path]::PruneEmptyAncestorDirectories($resolvedInstall, $preExistingNames.ToArray())
        }

        # Phase B: Place each staged relative file into $resolvedInstall/<rel> and prune empty ancestor dirs in $stageDir.
        foreach ($stagedRel in $stagedNames) {
            [JoyMedia.SetupWin32Path]::RecordStageMoveIntent($stageDir, $stagedRel, $stageDigests[$stagedRel])
            [JoyMedia.SetupWin32Path]::EnsureSafeParentDirectories($resolvedInstall, $stagedRel)
            Move-InstallEntry ([JoyMedia.SetupWin32Path]::CombineSafeRelativePath($stageDir, $stagedRel)) ([JoyMedia.SetupWin32Path]::CombineSafeRelativePath($resolvedInstall, $stagedRel))
        }
        [JoyMedia.SetupWin32Path]::PruneEmptyAncestorDirectories($stageDir, $stagedNames.ToArray())

        Assert-ValidJoyPayloadDirectory $resolvedInstall 'Installed JOY Media directory' $false $false

        $committedJournalJson = [JoyMedia.SetupWin32Path]::SerializeUpgradeJournal(
            1,
            'joy-media',
            $installMode,
            'committed',
            $swapToken,
            $stageDirName,
            $backupDirName,
            $stagedNames.ToArray(),
            $stageDigests,
            $replaceNames.ToArray(),
            $preExistingNames.ToArray()
        )
        [JoyMedia.SetupWin32Path]::PublishJournalAtomically($resolvedInstall, $committedJournalJson)
        $installCommitted = $true
    } catch {
        $swapError = $_
        if (-not $swappingJournalPublished) {
            Clear-JournalTempFiles $resolvedInstall
            try {
                if ([System.IO.Directory]::Exists($backupDir) -and [System.IO.Directory]::GetFileSystemEntries($backupDir).Length -eq 0) {
                    [System.IO.Directory]::Delete($backupDir, $false)
                }
            } catch { }
            try {
                if ([System.IO.Directory]::Exists($stageDir)) {
                    [JoyMedia.SetupWin32Path]::RetireStageDirectoryScoped($stageDir, $stagedNames.ToArray())
                }
            } catch { }
            if ($isFreshInstall -and [System.IO.File]::Exists($journalPath)) {
                try { Remove-RegularNonReparseFileIfExists $journalPath } catch { }
            }
            throw $swapError
        }

        $allUnplaced = $true
        for ($idx = $stagedNames.Count - 1; $idx -ge 0; $idx--) {
            $sRel = $stagedNames[$idx]
            try {
                if (-not (Test-SafeRelativeEntryExists $resolvedInstall $sRel)) { continue }
                $inStage = Test-SafeRelativeEntryExists $stageDir $sRel
                $inBackup = Test-SafeRelativeEntryExists $backupDir $sRel
                if ((-not $inStage) -or $inBackup -or (-not $preExistingSwapSet.Contains($sRel))) {
                    [System.IO.Directory]::CreateDirectory($stageDir) | Out-Null
                    if (-not $inStage) {
                        [JoyMedia.SetupWin32Path]::EnsureSafeParentDirectories($stageDir, $sRel)
                        Move-InstallEntry ([JoyMedia.SetupWin32Path]::CombineSafeRelativePath($resolvedInstall, $sRel)) ([JoyMedia.SetupWin32Path]::CombineSafeRelativePath($stageDir, $sRel))
                    } else {
                        [void]([JoyMedia.SetupWin32Path]::RemoveRegularNonReparseRelativeFileIfPresent($resolvedInstall, $sRel))
                    }
                    if (-not (Test-SafeRelativeEntryExists $resolvedInstall $sRel)) {
                        try { [JoyMedia.SetupWin32Path]::ClearStageMoveIntent($stageDir, $sRel) } catch { }
                    } else {
                        $allUnplaced = $false
                    }
                }
            } catch {
                $allUnplaced = $false
            }
        }
        try {
            [JoyMedia.SetupWin32Path]::PruneEmptyAncestorDirectories($resolvedInstall, $stagedNames.ToArray())
        } catch {
            $allUnplaced = $false
        }
        foreach ($sRel in $stagedNames) {
            try {
                $inStage = Test-SafeRelativeEntryExists $stageDir $sRel
                $inBackup = Test-SafeRelativeEntryExists $backupDir $sRel
                if (((-not $inStage) -or $inBackup -or (-not $preExistingSwapSet.Contains($sRel))) -and (Test-SafeRelativeEntryExists $resolvedInstall $sRel)) {
                    $allUnplaced = $false
                    break
                }
            } catch {
                $allUnplaced = $false
                break
            }
        }
        if ($allUnplaced) {
            $allRestored = $true
            for ($idx = $preExistingNames.Count - 1; $idx -ge 0; $idx--) {
                $pRel = $preExistingNames[$idx]
                try {
                    if (Test-SafeRelativeEntryExists $backupDir $pRel) {
                        [JoyMedia.SetupWin32Path]::EnsureSafeParentDirectories($resolvedInstall, $pRel)
                        Move-InstallEntry ([JoyMedia.SetupWin32Path]::CombineSafeRelativePath($backupDir, $pRel)) ([JoyMedia.SetupWin32Path]::CombineSafeRelativePath($resolvedInstall, $pRel))
                    }
                    if ((Test-SafeRelativeEntryExists $backupDir $pRel) -or -not (Test-SafeRelativeEntryExists $resolvedInstall $pRel)) {
                        $allRestored = $false
                    }
                } catch {
                    $allRestored = $false
                }
            }
            try {
                if ($preExistingNames.Count -gt 0) {
                    [JoyMedia.SetupWin32Path]::PruneEmptyAncestorDirectories($backupDir, $preExistingNames.ToArray())
                }
            } catch {
                $allRestored = $false
            }
            if ($allRestored -and (-not [System.IO.Directory]::Exists($backupDir) -or [System.IO.Directory]::GetFileSystemEntries($backupDir).Length -eq 0)) {
                $journalRemoved = $false
                try {
                    if ([System.IO.File]::Exists($journalPath)) {
                        Remove-RegularNonReparseFileIfExists $journalPath
                    }
                    $journalRemoved = -not (Test-EntryExists $journalPath)
                } catch {
                    $journalRemoved = $false
                }
                if ($journalRemoved) {
                    Clear-JournalTempFiles $resolvedInstall
                    if ([System.IO.Directory]::Exists($backupDir)) {
                        try { [System.IO.Directory]::Delete($backupDir, $false) } catch { }
                    }
                    if ([System.IO.Directory]::Exists($stageDir)) {
                        try { [JoyMedia.SetupWin32Path]::RetireStageDirectoryScoped($stageDir, $stagedNames.ToArray()) } catch { }
                    }
                }
            }
        }
        throw $swapError
    }

    Complete-CommittedUpgradeRetirement $resolvedInstall $stageDir $backupDir $journalPath $stagedNames.ToArray() $preExistingNames.ToArray()
} finally {
    if ($null -ne $lockStream) {
        try { $lockStream.Dispose() } catch { }
        $lockStream = $null
        try {
            if ([System.IO.File]::Exists($lockFilePath)) {
                [System.IO.File]::Delete($lockFilePath)
            }
        } catch { }
    }
    if ($createdInstallDir -and -not $installCommitted) {
        try {
            if ([System.IO.Directory]::Exists($resolvedInstall) -and [System.IO.Directory]::GetFileSystemEntries($resolvedInstall).Length -eq 0) {
                [System.IO.Directory]::Delete($resolvedInstall, $false)
            }
        } catch { }
    }
    if ($mutexOwned) {
        try { $installerMutex.ReleaseMutex() } catch { }
    }
    $installerMutex.Dispose()
}

$exePath = Join-Path $resolvedInstall "joy-media.exe"
$uninstallerCmd = Join-Path $resolvedInstall "uninstall.cmd"
if (-not (Test-RegularNonReparseRelativeFile $resolvedInstall 'uninstall.cmd' $true)) {
    throw "Installed uninstaller command is missing, empty, or unsafe: $uninstallerCmd"
}

# Create Shortcuts
$wsh = New-Object -ComObject WScript.Shell

# Desktop Shortcut
$desktopPath = [Environment]::GetFolderPath('Desktop')
$desktopShortcut = Join-Path $desktopPath "JOY Media.lnk"
$shortcut = $wsh.CreateShortcut($desktopShortcut)
$shortcut.TargetPath = $exePath
$shortcut.WorkingDirectory = $resolvedInstall
$shortcut.Description = "JOY Media Desktop Application"
$shortcut.Save()

# Start Menu Shortcut
$startMenuDir = Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs"
$startMenuShortcut = Join-Path $startMenuDir "JOY Media.lnk"
$smShortcut = $wsh.CreateShortcut($startMenuShortcut)
$smShortcut.TargetPath = $exePath
$smShortcut.WorkingDirectory = $resolvedInstall
$smShortcut.Description = "JOY Media Desktop Application"
$smShortcut.Save()

# Register InstallPath\\bin (the CLI launchers) in the User PATH. An InstallPath entry that v1.1.0 or earlier added
# is removed: that folder holds the GUI joy-media.exe, which would shadow the joy-media CLI in PowerShell.
function Get-PathWithCliDir([string]$PathValue, [string]$Install) {
    # @() keeps a single entry an array. Without it, "$parts + $bin" joined a one-entry PATH and the
    # bin folder into one string with no separator.
    $parts = @(if ($PathValue) { $PathValue -split ';' | Where-Object { $_ -ne '' } })
    $root = $Install.TrimEnd('\\')
    $bin = $root + '\\bin'
    $kept = @($parts | Where-Object { $_.TrimEnd('\\') -ine $root })
    $hasBin = @($kept | Where-Object { $_.TrimEnd('\\') -ieq $bin }).Count -gt 0
    if ($hasBin -and $kept.Count -eq $parts.Count) { return $null }
    if ($hasBin) { return ($kept -join ';') }
    return (($kept + $bin) -join ';')
}
$userPath = [Environment]::GetEnvironmentVariable("Path", [EnvironmentVariableTarget]::User)
$newPath = Get-PathWithCliDir $userPath $resolvedInstall
if ($null -ne $newPath) {
    [Environment]::SetEnvironmentVariable("Path", $newPath, [EnvironmentVariableTarget]::User)
    $env:Path = "$env:Path;$(Join-Path $resolvedInstall 'bin')"
    Write-Host "Added $(Join-Path $resolvedInstall 'bin') to User PATH ('joy' and 'joy-media' commands registered globally)." -ForegroundColor Green
}

# Register Uninstaller in Windows Registry
$uninstallerCmd = Join-Path $resolvedInstall "uninstall.cmd"
if (-not (Test-RegularNonReparseRelativeFile $resolvedInstall 'uninstall.cmd' $true)) {
    throw "Installed uninstaller command is missing, empty, or unsafe: $uninstallerCmd"
}
$uninstallKey = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\JoyMedia"
New-Item -Path $uninstallKey -Force | Out-Null
Set-ItemProperty -Path $uninstallKey -Name "DisplayName" -Value "JOY Media" -Force
Set-ItemProperty -Path $uninstallKey -Name "DisplayVersion" -Value "${version}" -Force
Set-ItemProperty -Path $uninstallKey -Name "Publisher" -Value "JOY Team" -Force
Set-ItemProperty -Path $uninstallKey -Name "DisplayIcon" -Value $exePath -Force
Set-ItemProperty -Path $uninstallKey -Name "InstallLocation" -Value $resolvedInstall -Force
Set-ItemProperty -Path $uninstallKey -Name "UninstallString" -Value ('"' + $uninstallerCmd + '"') -Force

Write-Host "JOY Media successfully installed!" -ForegroundColor Green
if (-not $Silent) {
    Write-Host "Launch JOY Media from Desktop/Start Menu, or run 'joy doctor' from any terminal."
}
`;
}

const UNINSTALL_WIN32_CSHARP_SOURCE = String.raw`using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace JoyMedia {
    public static class UninstallWin32Path {
        private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
        private const uint MOVEFILE_REPLACE_EXISTING = 0x00000001;
        private const uint MOVEFILE_WRITE_THROUGH = 0x00000008;
        private const string LockFileName = ".joy-upgrade.lock";
        private const string UpgradeJournalFileName = ".joy-upgrade-journal.json";
        private const string UpgradeJournalTempPrefix = ".joy-upgrade-journal.json.tmp-";
        private const string UninstallJournalFileName = ".joy-uninstall-journal.json";
        private const string UninstallJournalTempPrefix = ".joy-uninstall-journal.json.tmp-";
        private const string StageDirPrefix = ".joy-upgrade-stage-";
        private const string QuarantineDirPrefix = ".joy-upgrade-quarantine-";
        private const string StageFingerprintsFileName = ".joy-stage-fingerprints.json";
        private const string StageMovedDirName = ".joy-moved";
        private const string HostCapabilitiesFileName = "host-capabilities.json";
        private const string InstallReceiptFileName = "install-receipt.json";
        private const string JoyExeRelativePath = "joy-media.exe";
        private const string JoyAppPackageJsonRelativePath = "resources/app/package.json";
        private const string JoyDefaultMainEntryRelativePath = "resources/app/dist/main/electron-entry.js";
        private const long MaxPackageJsonBytes = 1024 * 1024;
        private const long MaxUninstallJournalBytes = 4 * 1024 * 1024;
        private const long MaxManifestJsonBytes = 16 * 1024 * 1024;

        [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFileW(
            string lpFileName,
            uint dwDesiredAccess,
            FileShare dwShareMode,
            IntPtr lpSecurityAttributes,
            FileMode dwCreationDisposition,
            uint dwFlagsAndAttributes,
            IntPtr hTemplateFile);

        [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetFinalPathNameByHandleW(
            SafeFileHandle hFile,
            StringBuilder lpszFilePath,
            uint cchFilePath,
            uint dwFlags);

        [DllImport("kernel32.dll", EntryPoint = "MoveFileExW", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool MoveFileExW(
            string lpExistingFileName,
            string lpNewFileName,
            uint dwFlags);

        public static string ResolveExistingFinalPath(string existingPath) {
            using (SafeFileHandle handle = CreateFileW(
                existingPath,
                0,
                FileShare.ReadWrite | FileShare.Delete,
                IntPtr.Zero,
                FileMode.Open,
                FILE_FLAG_BACKUP_SEMANTICS,
                IntPtr.Zero))
            {
                if (handle == null || handle.IsInvalid) {
                    throw new IOException(
                        "Unable to open path handle for canonical resolution: " + existingPath,
                        Marshal.GetHRForLastWin32Error());
                }
                StringBuilder sb = new StringBuilder(512);
                uint len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
                if (len >= sb.Capacity) {
                    sb = new StringBuilder((int)len + 1);
                    len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
                }
                if (len == 0) {
                    throw new IOException(
                        "Unable to resolve canonical path: " + existingPath,
                        Marshal.GetHRForLastWin32Error());
                }
                string raw = sb.ToString(0, (int)len);
                if (raw.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) {
                    raw = @"\\" + raw.Substring(8);
                } else if (raw.StartsWith(@"\\?\", StringComparison.OrdinalIgnoreCase)) {
                    raw = raw.Substring(4);
                }
                return raw;
            }
        }

        public static void AtomicReplaceFile(string sourceTempPath, string destinationPath) {
            if (!MoveFileExW(sourceTempPath, destinationPath, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
                throw new IOException(
                    "Unable to atomically publish file: " + destinationPath,
                    Marshal.GetHRForLastWin32Error());
            }
        }

        public static string[] ParseValidatedUninstallJournalOrNull(string installDir) {
            string journalPath = Path.Combine(installDir, UninstallJournalFileName);
            FileAttributes attrs;
            if (!TryGetAttributes(journalPath, out attrs)) {
                return null;
            }
            if ((attrs & FileAttributes.Directory) != 0 ||
                (attrs & FileAttributes.ReparsePoint) != 0) {
                throw new InvalidOperationException(
                    "Refusing uninstall because " + UninstallJournalFileName + " is a directory or reparse point: " + journalPath);
            }
            FileInfo fi = new FileInfo(journalPath);
            if (!fi.Exists || fi.Length <= 0 || fi.Length > MaxUninstallJournalBytes) {
                throw new InvalidOperationException(
                    "Refusing uninstall because " + UninstallJournalFileName + " is empty or oversized: " + journalPath);
            }
            string jsonText;
            try {
                jsonText = File.ReadAllText(journalPath, new UTF8Encoding(false, true));
            } catch (Exception ex) {
                throw new InvalidOperationException(
                    "Refusing uninstall because " + UninstallJournalFileName + " could not be read: " + ex.Message);
            }

            int schemaVersion;
            string product;
            string[] rawOwned;
            if (!TryParseStrictUninstallJournalJson(jsonText, out schemaVersion, out product, out rawOwned)) {
                throw new InvalidOperationException(
                    "Refusing uninstall because " + UninstallJournalFileName + " failed strict schema validation: " + journalPath);
            }
            if (schemaVersion != 1 ||
                !string.Equals(product, "joy-media", StringComparison.Ordinal) ||
                rawOwned == null ||
                rawOwned.Length == 0) {
                throw new InvalidOperationException(
                    "Refusing uninstall because " + UninstallJournalFileName + " has invalid schema header or empty ownedFiles: " + journalPath);
            }

            List<string> validated = new List<string>(rawOwned.Length);
            HashSet<string> lowerSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < rawOwned.Length; i++) {
                string rel = ValidateSafeOwnedRelativeFilePath(rawOwned[i], UninstallJournalFileName);
                lowerSet.Add(rel);
                validated.Add(rel);
            }
            if (!lowerSet.Contains(JoyExeRelativePath) ||
                !lowerSet.Contains(JoyAppPackageJsonRelativePath)) {
                throw new InvalidOperationException(
                    "Refusing uninstall because " + UninstallJournalFileName + " is missing required JOY markers: " + journalPath);
            }
            return OrderOwnedFilesForSafeUninstall(validated, null);
        }

        public static void PublishUninstallJournalAtomically(string installDir, string[] orderedOwnedFiles) {
            string journalPath = Path.Combine(installDir, UninstallJournalFileName);
            FileAttributes existingAttrs;
            if (TryGetAttributes(journalPath, out existingAttrs)) {
                if ((existingAttrs & FileAttributes.Directory) != 0 ||
                    (existingAttrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Refusing to overwrite unsafe uninstall journal entry: " + journalPath);
                }
            }

            StringBuilder sb = new StringBuilder(1024);
            sb.Append("{\n  \"schemaVersion\": 1,\n  \"product\": \"joy-media\",\n  \"ownedFiles\": [\n");
            for (int i = 0; i < orderedOwnedFiles.Length; i++) {
                if (i > 0) sb.Append(",\n");
                sb.Append("    ");
                AppendJsonString(sb, orderedOwnedFiles[i]);
            }
            sb.Append("\n  ]\n}\n");

            string tempPath = Path.Combine(
                installDir,
                UninstallJournalTempPrefix + Guid.NewGuid().ToString("N").ToLowerInvariant());
            byte[] utf8 = new UTF8Encoding(false).GetBytes(sb.ToString());
            try {
                using (FileStream fs = new FileStream(
                    tempPath,
                    FileMode.CreateNew,
                    FileAccess.Write,
                    FileShare.None))
                {
                    fs.Write(utf8, 0, utf8.Length);
                    fs.Flush(true);
                }
                AtomicReplaceFile(tempPath, journalPath);
            } catch {
                try { if (File.Exists(tempPath)) File.Delete(tempPath); } catch { }
                throw;
            }
        }

        public static string[] CollectAndOrderOwnedFilesForFreshUninstall(
            string installDir,
            string[] ownedRootMetadataAndShims,
            string[] legacyKnownOwnedFiles)
        {
            if (!IsRegularNonReparseRelativeFile(installDir, JoyExeRelativePath, true)) {
                throw new InvalidOperationException(
                    "Refusing to uninstall directory missing verified joy-media.exe: " + installDir);
            }
            string normalizedMainRel = VerifyInstalledPackageManifestAndMain(installDir);

            List<string> hostCapFiles = ParseInventoryRelativeFilePathsOrNull(installDir, HostCapabilitiesFileName);
            List<string> receiptFiles = ParseInventoryRelativeFilePathsOrNull(installDir, InstallReceiptFileName);

            List<string> rawList = new List<string>();
            if (hostCapFiles != null || receiptFiles != null) {
                if (hostCapFiles != null) rawList.AddRange(hostCapFiles);
                if (receiptFiles != null) rawList.AddRange(receiptFiles);
                if (ownedRootMetadataAndShims != null) rawList.AddRange(ownedRootMetadataAndShims);
                rawList.Add(normalizedMainRel);
            } else {
                if (legacyKnownOwnedFiles != null) rawList.AddRange(legacyKnownOwnedFiles);
                rawList.Add(normalizedMainRel);
            }

            return OrderOwnedFilesForSafeUninstall(rawList, normalizedMainRel);
        }

        public static bool DeleteOwnedRelativeFileSafely(string rootDir, string relativePath) {
            string validated = ValidateSafeOwnedRelativeFilePath(relativePath, "uninstall-delete");
            string[] segments = validated.Split('/');
            string cursor = rootDir;
            for (int i = 0; i < segments.Length - 1; i++) {
                cursor = Path.Combine(cursor, segments[i]);
                FileAttributes dirAttrs;
                if (!TryGetAttributes(cursor, out dirAttrs)) {
                    return false;
                }
                if ((dirAttrs & FileAttributes.Directory) == 0 ||
                    (dirAttrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Refusing to traverse symlink or non-directory during uninstall: " + cursor);
                }
            }

            string leafPath = Path.Combine(cursor, segments[segments.Length - 1]);
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(600);
            while (true) {
                FileAttributes leafAttrs;
                if (!TryGetAttributes(leafPath, out leafAttrs)) {
                    return false;
                }
                if ((leafAttrs & FileAttributes.Directory) != 0 ||
                    (leafAttrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Refusing to delete symlink or directory at file path during uninstall: " + leafPath);
                }
                try {
                    if ((leafAttrs & FileAttributes.ReadOnly) != 0) {
                        File.SetAttributes(leafPath, leafAttrs & ~FileAttributes.ReadOnly);
                    }
                    File.Delete(leafPath);
                    return true;
                } catch {
                    if (DateTime.UtcNow >= deadline) {
                        throw;
                    }
                    Thread.Sleep(150);
                }
            }
        }

        public static void SweepWellFormedTransientControlEntries(string installDir) {
            foreach (string topFull in Directory.GetFileSystemEntries(installDir)) {
                string topName = Path.GetFileName(topFull);
                string lower = topName.ToLowerInvariant();
                if (lower == LockFileName || lower == UninstallJournalFileName) {
                    continue;
                }
                if ((lower.StartsWith(UpgradeJournalTempPrefix, StringComparison.Ordinal) &&
                     IsLowerHex(lower.Substring(UpgradeJournalTempPrefix.Length), 32)) ||
                    (lower.StartsWith(UninstallJournalTempPrefix, StringComparison.Ordinal) &&
                     IsLowerHex(lower.Substring(UninstallJournalTempPrefix.Length), 32))) {
                    FileAttributes attrs;
                    if (!TryGetAttributes(topFull, out attrs)) continue;
                    if ((attrs & FileAttributes.Directory) != 0 ||
                        (attrs & FileAttributes.ReparsePoint) != 0) {
                        throw new InvalidOperationException(
                            "Refusing unsafe transient control file during uninstall: " + topFull);
                    }
                    if ((attrs & FileAttributes.ReadOnly) != 0) {
                        File.SetAttributes(topFull, attrs & ~FileAttributes.ReadOnly);
                    }
                    File.Delete(topFull);
                } else if ((lower.StartsWith(StageDirPrefix, StringComparison.Ordinal) &&
                            IsLowerHex(lower.Substring(StageDirPrefix.Length), 32)) ||
                           (lower.StartsWith(QuarantineDirPrefix, StringComparison.Ordinal) &&
                            IsLowerHex(lower.Substring(QuarantineDirPrefix.Length), 32))) {
                    RemoveNonReparseTransientTree(topFull);
                }
            }
        }

        public static void PruneEmptyAncestorDirectories(string rootDir, string[] relativeFilePaths) {
            if (string.IsNullOrEmpty(rootDir) || relativeFilePaths == null || relativeFilePaths.Length == 0) {
                return;
            }
            Dictionary<string, string> candidateDirs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < relativeFilePaths.Length; i++) {
                string rel = relativeFilePaths[i];
                if (string.IsNullOrEmpty(rel)) continue;
                string[] segments = rel.Split(new char[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
                if (segments.Length > 1) {
                    string prefix = segments[0];
                    if (!candidateDirs.ContainsKey(prefix)) candidateDirs[prefix] = prefix;
                    for (int s = 1; s < segments.Length - 1; s++) {
                        prefix = prefix + "/" + segments[s];
                        if (!candidateDirs.ContainsKey(prefix)) candidateDirs[prefix] = prefix;
                    }
                }
            }
            List<string> orderedDirs = new List<string>(candidateDirs.Values);
            orderedDirs.Sort(delegate(string a, string b) {
                int cmp = b.Length.CompareTo(a.Length);
                return cmp != 0 ? cmp : StringComparer.OrdinalIgnoreCase.Compare(a, b);
            });
            for (int i = 0; i < orderedDirs.Count; i++) {
                string[] segments = orderedDirs[i].Split('/');
                string cursor = rootDir;
                bool ok = true;
                for (int s = 0; s < segments.Length; s++) {
                    if (!IsSafeSegment(segments[s])) { ok = false; break; }
                    cursor = Path.Combine(cursor, segments[s]);
                    FileAttributes attrs;
                    if (!TryGetAttributes(cursor, out attrs) ||
                        (attrs & FileAttributes.Directory) == 0 ||
                        (attrs & FileAttributes.ReparsePoint) != 0) {
                        ok = false;
                        break;
                    }
                }
                if (ok && Directory.GetFileSystemEntries(cursor).Length == 0) {
                    FileAttributes da = File.GetAttributes(cursor);
                    if ((da & FileAttributes.ReadOnly) != 0) {
                        File.SetAttributes(cursor, da & ~FileAttributes.ReadOnly);
                    }
                    Directory.Delete(cursor, false);
                }
            }
        }

        private static void RemoveNonReparseTransientTree(string dirPath) {
            FileAttributes attrs;
            if (!TryGetAttributes(dirPath, out attrs)) return;
            if ((attrs & FileAttributes.ReparsePoint) != 0 ||
                (attrs & FileAttributes.Directory) == 0) {
                throw new InvalidOperationException(
                    "Refusing unsafe transient control directory during uninstall: " + dirPath);
            }
            foreach (string child in Directory.GetFileSystemEntries(dirPath)) {
                FileAttributes cAttrs;
                if (!TryGetAttributes(child, out cAttrs)) continue;
                if ((cAttrs & FileAttributes.ReparsePoint) != 0) {
                    throw new InvalidOperationException(
                        "Refusing symlink inside transient control directory: " + child);
                }
                if ((cAttrs & FileAttributes.Directory) != 0) {
                    RemoveNonReparseTransientTree(child);
                } else {
                    if ((cAttrs & FileAttributes.ReadOnly) != 0) {
                        File.SetAttributes(child, cAttrs & ~FileAttributes.ReadOnly);
                    }
                    File.Delete(child);
                }
            }
            if ((attrs & FileAttributes.ReadOnly) != 0) {
                File.SetAttributes(dirPath, attrs & ~FileAttributes.ReadOnly);
            }
            Directory.Delete(dirPath, false);
        }

        private static int GetUninstallDeletionPriority(string relPath, string extraMainRelLower) {
            string lower = relPath.ToLowerInvariant();
            if (lower == "uninstall.cmd") return 40;
            if (lower == JoyExeRelativePath) return 32;
            if (lower == JoyAppPackageJsonRelativePath) return 31;
            if (lower == JoyDefaultMainEntryRelativePath ||
                (!string.IsNullOrEmpty(extraMainRelLower) && lower == extraMainRelLower)) {
                return 30;
            }
            if (lower == HostCapabilitiesFileName || lower == InstallReceiptFileName) {
                return 20;
            }
            if (lower == "setup-joymedia.ps1" ||
                lower == "install.cmd" ||
                lower == "joy.cmd" ||
                lower == "joy-media.cmd") {
                return 10;
            }
            return 0;
        }

        private static string[] OrderOwnedFilesForSafeUninstall(IEnumerable<string> relPaths, string extraMainRel) {
            Dictionary<string, string> byLower = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (string rel in relPaths) {
                if (string.IsNullOrEmpty(rel)) continue;
                string validated = ValidateSafeOwnedRelativeFilePath(rel, "owned-files");
                if (!byLower.ContainsKey(validated)) {
                    byLower[validated] = validated;
                }
            }
            string extraLower = string.IsNullOrEmpty(extraMainRel) ? null : extraMainRel.ToLowerInvariant();
            List<string> list = new List<string>(byLower.Values);
            list.Sort(delegate(string a, string b) {
                int pa = GetUninstallDeletionPriority(a, extraLower);
                int pb = GetUninstallDeletionPriority(b, extraLower);
                if (pa != pb) return pa.CompareTo(pb);
                return StringComparer.OrdinalIgnoreCase.Compare(a, b);
            });
            return list.ToArray();
        }

        private static string ValidateSafeOwnedRelativeFilePath(string rel, string sourceLabel) {
            if (string.IsNullOrEmpty(rel) ||
                rel[0] == '/' ||
                rel[rel.Length - 1] == '/' ||
                rel.IndexOf('\\') >= 0 ||
                rel.IndexOf(':') >= 0) {
                throw new InvalidOperationException(
                    "Refusing uninstall due to invalid path in " + sourceLabel + ": " + (rel ?? "<null>"));
            }
            string[] segments = rel.Split('/');
            if (segments.Length == 0 || IsReservedControlName(segments[0])) {
                throw new InvalidOperationException(
                    "Refusing uninstall due to reserved segment in " + sourceLabel + ": " + rel);
            }
            for (int i = 0; i < segments.Length; i++) {
                if (!IsSafeSegment(segments[i])) {
                    throw new InvalidOperationException(
                        "Refusing uninstall due to unsafe segment in " + sourceLabel + ": " + rel);
                }
            }
            return rel;
        }

        private static bool IsReservedControlName(string entryName) {
            if (string.IsNullOrEmpty(entryName)) return false;
            return string.Equals(entryName, StageFingerprintsFileName, StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(entryName, StageMovedDirName, StringComparison.OrdinalIgnoreCase) ||
                   entryName.StartsWith(".joy-upgrade", StringComparison.OrdinalIgnoreCase) ||
                   entryName.StartsWith(".joy-uninstall", StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsSafeSegment(string seg) {
            if (string.IsNullOrWhiteSpace(seg)) return false;
            if (seg == "." || seg == "..") return false;
            for (int i = 0; i < seg.Length; i++) {
                char c = seg[i];
                if (c < 0x20 || c == '\\' || c == '/' || c == ':') return false;
            }
            return true;
        }

        private static bool IsRegularNonReparseRelativeFile(string rootDir, string relativePath, bool requireNonEmpty) {
            FileAttributes rootAttrs;
            if (!TryGetAttributes(rootDir, out rootAttrs) ||
                (rootAttrs & FileAttributes.Directory) == 0 ||
                (rootAttrs & FileAttributes.ReparsePoint) != 0) {
                return false;
            }
            string[] segments = relativePath.Split(new char[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
            if (segments.Length == 0) return false;
            string cursor = rootDir;
            for (int i = 0; i < segments.Length; i++) {
                if (!IsSafeSegment(segments[i])) return false;
                cursor = Path.Combine(cursor, segments[i]);
                FileAttributes attrs;
                if (!TryGetAttributes(cursor, out attrs) ||
                    (attrs & FileAttributes.ReparsePoint) != 0) {
                    return false;
                }
                if (i < segments.Length - 1) {
                    if ((attrs & FileAttributes.Directory) == 0) return false;
                } else {
                    if ((attrs & FileAttributes.Directory) != 0) return false;
                    if (requireNonEmpty) {
                        FileInfo fi = new FileInfo(cursor);
                        if (!fi.Exists || fi.Length <= 0) return false;
                    }
                }
            }
            return true;
        }

        private static string VerifyInstalledPackageManifestAndMain(string installDir) {
            if (!IsRegularNonReparseRelativeFile(installDir, JoyAppPackageJsonRelativePath, true)) {
                throw new InvalidOperationException(
                    "Refusing uninstall: missing or unsafe resources/app/package.json in " + installDir);
            }
            string fullPath = Path.Combine(
                installDir,
                JoyAppPackageJsonRelativePath.Replace('/', Path.DirectorySeparatorChar));
            FileInfo fi = new FileInfo(fullPath);
            if (!fi.Exists || fi.Length <= 0 || fi.Length > MaxPackageJsonBytes) {
                throw new InvalidOperationException(
                    "Refusing uninstall: invalid size on resources/app/package.json in " + installDir);
            }
            string jsonText = File.ReadAllText(fullPath, new UTF8Encoding(false, true));
            string pkgName;
            string pkgVersion;
            string pkgMain;
            if (!TryParsePackageIdentity(jsonText, out pkgName, out pkgVersion, out pkgMain)) {
                throw new InvalidOperationException(
                    "Refusing uninstall: malformed resources/app/package.json in " + installDir);
            }
            if (!(string.Equals(pkgName, "@joy-media/desktop", StringComparison.Ordinal) ||
                  string.Equals(pkgName, "joy-media", StringComparison.Ordinal)) ||
                !IsValidSemver(pkgVersion)) {
                throw new InvalidOperationException(
                    "Refusing uninstall: unexpected package identity in " + installDir);
            }
            if (string.IsNullOrWhiteSpace(pkgMain) ||
                pkgMain.IndexOf(':') >= 0 ||
                pkgMain.IndexOf('\\') >= 0 ||
                pkgMain[0] == '/' ||
                pkgMain[pkgMain.Length - 1] == '/') {
                throw new InvalidOperationException(
                    "Refusing uninstall: invalid package main in " + installDir);
            }
            for (int i = 0; i < pkgMain.Length; i++) {
                if (pkgMain[i] < 0x20) {
                    throw new InvalidOperationException("Refusing uninstall: control char in package main.");
                }
            }
            string trimmed = pkgMain.StartsWith("./", StringComparison.Ordinal)
                ? pkgMain.Substring(2)
                : pkgMain;
            if (string.IsNullOrEmpty(trimmed) || trimmed[0] == '/') {
                throw new InvalidOperationException("Refusing uninstall: empty package main.");
            }
            string[] mainSegs = trimmed.Split('/');
            for (int i = 0; i < mainSegs.Length; i++) {
                if (!IsSafeSegment(mainSegs[i])) {
                    throw new InvalidOperationException("Refusing uninstall: unsafe package main segment.");
                }
            }
            string normalizedMainRel = "resources/app/" + string.Join("/", mainSegs);
            if (!IsRegularNonReparseRelativeFile(installDir, normalizedMainRel, true)) {
                throw new InvalidOperationException(
                    "Refusing uninstall: missing or unsafe Electron main entrypoint '" + normalizedMainRel + "' in " + installDir);
            }
            return normalizedMainRel;
        }

        private static List<string> ParseInventoryRelativeFilePathsOrNull(string installDir, string manifestFileName) {
            string manifestPath = Path.Combine(installDir, manifestFileName);
            FileAttributes attrs;
            if (!TryGetAttributes(manifestPath, out attrs)) {
                return null;
            }
            if ((attrs & FileAttributes.Directory) != 0 ||
                (attrs & FileAttributes.ReparsePoint) != 0) {
                throw new InvalidOperationException(
                    "Refusing uninstall because " + manifestFileName + " is unsafe: " + manifestPath);
            }
            FileInfo fi = new FileInfo(manifestPath);
            if (!fi.Exists || fi.Length <= 0 || fi.Length > MaxManifestJsonBytes) {
                throw new InvalidOperationException(
                    "Refusing uninstall because " + manifestFileName + " is empty or oversized: " + manifestPath);
            }
            string jsonText;
            try {
                jsonText = File.ReadAllText(manifestPath, new UTF8Encoding(false, true));
            } catch (Exception ex) {
                throw new InvalidOperationException(
                    "Refusing uninstall because " + manifestFileName + " could not be read: " + ex.Message);
            }
            List<string> rawPaths;
            if (!TryParseInventoryFilesPathList(jsonText, out rawPaths) ||
                rawPaths == null ||
                rawPaths.Count == 0) {
                throw new InvalidOperationException(
                    "Refusing uninstall because " + manifestFileName + " is malformed or contains no valid files list: " + manifestPath);
            }
            List<string> validated = new List<string>(rawPaths.Count);
            for (int i = 0; i < rawPaths.Count; i++) {
                validated.Add(ValidateSafeOwnedRelativeFilePath(rawPaths[i], manifestFileName));
            }
            return validated;
        }

        private static bool TryParseStrictUninstallJournalJson(
            string jsonText,
            out int schemaVersion,
            out string product,
            out string[] ownedFiles)
        {
            schemaVersion = 0;
            product = null;
            ownedFiles = null;
            if (string.IsNullOrWhiteSpace(jsonText)) return false;
            try {
                int pos = 0;
                if (jsonText.Length > 0 && jsonText[0] == '\uFEFF') pos = 1;
                SkipWhitespace(jsonText, ref pos);
                if (pos >= jsonText.Length || jsonText[pos] != '{') return false;
                pos++;

                HashSet<string> seenKeys = new HashSet<string>(StringComparer.Ordinal);
                SkipWhitespace(jsonText, ref pos);
                if (pos < jsonText.Length && jsonText[pos] == '}') return false;

                while (true) {
                    SkipWhitespace(jsonText, ref pos);
                    string key = ParseJsonString(jsonText, ref pos);
                    if (!seenKeys.Add(key)) return false;
                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length || jsonText[pos] != ':') return false;
                    pos++;
                    SkipWhitespace(jsonText, ref pos);

                    if (string.Equals(key, "schemaVersion", StringComparison.Ordinal)) {
                        long ver = ParseNonNegativeJsonInt64(jsonText, ref pos);
                        if (ver > int.MaxValue) return false;
                        schemaVersion = (int)ver;
                    } else if (string.Equals(key, "product", StringComparison.Ordinal)) {
                        product = ParseJsonString(jsonText, ref pos);
                    } else if (string.Equals(key, "ownedFiles", StringComparison.Ordinal)) {
                        ownedFiles = ParseStringArray(jsonText, ref pos);
                    } else {
                        return false;
                    }

                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length) return false;
                    if (jsonText[pos] == '}') {
                        pos++;
                        break;
                    }
                    if (jsonText[pos] != ',') return false;
                    pos++;
                }

                SkipWhitespace(jsonText, ref pos);
                return pos == jsonText.Length && seenKeys.Count == 3;
            } catch {
                schemaVersion = 0;
                product = null;
                ownedFiles = null;
                return false;
            }
        }

        private static bool TryParseInventoryFilesPathList(string jsonText, out List<string> paths) {
            paths = null;
            if (string.IsNullOrWhiteSpace(jsonText)) return false;
            try {
                int pos = 0;
                if (jsonText.Length > 0 && jsonText[0] == '\uFEFF') pos = 1;
                SkipWhitespace(jsonText, ref pos);
                if (pos >= jsonText.Length || jsonText[pos] != '{') return false;
                pos++;

                HashSet<string> seenRootKeys = new HashSet<string>(StringComparer.Ordinal);
                List<string> parsedFiles = null;
                bool sawFiles = false;
                SkipWhitespace(jsonText, ref pos);
                if (pos < jsonText.Length && jsonText[pos] == '}') return false;

                while (true) {
                    SkipWhitespace(jsonText, ref pos);
                    string key = ParseJsonString(jsonText, ref pos);
                    if (!seenRootKeys.Add(key)) return false;
                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length || jsonText[pos] != ':') return false;
                    pos++;
                    SkipWhitespace(jsonText, ref pos);

                    if (string.Equals(key, "files", StringComparison.Ordinal)) {
                        sawFiles = true;
                        if (pos >= jsonText.Length || jsonText[pos] != '[') return false;
                        pos++;
                        parsedFiles = new List<string>();
                        SkipWhitespace(jsonText, ref pos);
                        if (pos < jsonText.Length && jsonText[pos] == ']') {
                            pos++;
                        } else {
                            while (true) {
                                SkipWhitespace(jsonText, ref pos);
                                if (pos >= jsonText.Length || jsonText[pos] != '{') return false;
                                pos++;
                                HashSet<string> seenItemKeys = new HashSet<string>(StringComparer.Ordinal);
                                string itemPath = null;
                                bool sawItemPath = false;
                                SkipWhitespace(jsonText, ref pos);
                                if (pos < jsonText.Length && jsonText[pos] == '}') return false;
                                while (true) {
                                    SkipWhitespace(jsonText, ref pos);
                                    string prop = ParseJsonString(jsonText, ref pos);
                                    if (!seenItemKeys.Add(prop)) return false;
                                    SkipWhitespace(jsonText, ref pos);
                                    if (pos >= jsonText.Length || jsonText[pos] != ':') return false;
                                    pos++;
                                    SkipWhitespace(jsonText, ref pos);
                                    if (string.Equals(prop, "path", StringComparison.Ordinal)) {
                                        sawItemPath = true;
                                        itemPath = ParseJsonString(jsonText, ref pos);
                                    } else {
                                        SkipJsonValue(jsonText, ref pos);
                                    }
                                    SkipWhitespace(jsonText, ref pos);
                                    if (pos >= jsonText.Length) return false;
                                    if (jsonText[pos] == '}') { pos++; break; }
                                    if (jsonText[pos] != ',') return false;
                                    pos++;
                                }
                                if (!sawItemPath || string.IsNullOrEmpty(itemPath)) return false;
                                parsedFiles.Add(itemPath);
                                SkipWhitespace(jsonText, ref pos);
                                if (pos >= jsonText.Length) return false;
                                if (jsonText[pos] == ']') { pos++; break; }
                                if (jsonText[pos] != ',') return false;
                                pos++;
                            }
                        }
                    } else {
                        SkipJsonValue(jsonText, ref pos);
                    }

                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length) return false;
                    if (jsonText[pos] == '}') { pos++; break; }
                    if (jsonText[pos] != ',') return false;
                    pos++;
                }

                SkipWhitespace(jsonText, ref pos);
                if (pos != jsonText.Length || !sawFiles || parsedFiles == null || parsedFiles.Count == 0) {
                    return false;
                }
                paths = parsedFiles;
                return true;
            } catch {
                paths = null;
                return false;
            }
        }

        private static bool TryParsePackageIdentity(
            string jsonText,
            out string packageName,
            out string packageVersion,
            out string packageMain)
        {
            packageName = null;
            packageVersion = null;
            packageMain = null;
            if (string.IsNullOrWhiteSpace(jsonText)) return false;
            try {
                int pos = 0;
                if (jsonText.Length > 0 && jsonText[0] == '\uFEFF') pos = 1;
                SkipWhitespace(jsonText, ref pos);
                if (pos >= jsonText.Length || jsonText[pos] != '{') return false;
                pos++;
                HashSet<string> seenKeys = new HashSet<string>(StringComparer.Ordinal);
                bool sawName = false;
                bool sawVersion = false;
                bool sawMain = false;
                SkipWhitespace(jsonText, ref pos);
                if (pos < jsonText.Length && jsonText[pos] == '}') return false;
                while (true) {
                    SkipWhitespace(jsonText, ref pos);
                    string key = ParseJsonString(jsonText, ref pos);
                    if (!seenKeys.Add(key)) return false;
                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length || jsonText[pos] != ':') return false;
                    pos++;
                    SkipWhitespace(jsonText, ref pos);
                    if (string.Equals(key, "name", StringComparison.Ordinal)) {
                        sawName = true;
                        packageName = ParseJsonString(jsonText, ref pos);
                    } else if (string.Equals(key, "version", StringComparison.Ordinal)) {
                        sawVersion = true;
                        packageVersion = ParseJsonString(jsonText, ref pos);
                    } else if (string.Equals(key, "main", StringComparison.Ordinal)) {
                        sawMain = true;
                        packageMain = ParseJsonString(jsonText, ref pos);
                    } else {
                        SkipJsonValue(jsonText, ref pos);
                    }
                    SkipWhitespace(jsonText, ref pos);
                    if (pos >= jsonText.Length) return false;
                    if (jsonText[pos] == '}') { pos++; break; }
                    if (jsonText[pos] != ',') return false;
                    pos++;
                }
                SkipWhitespace(jsonText, ref pos);
                return pos == jsonText.Length && sawName && sawVersion && sawMain;
            } catch {
                packageName = null;
                packageVersion = null;
                packageMain = null;
                return false;
            }
        }

        private static bool IsValidSemver(string version) {
            if (string.IsNullOrEmpty(version)) return false;
            int dashIdx = version.IndexOf('-');
            string corePart = dashIdx >= 0 ? version.Substring(0, dashIdx) : version;
            string[] coreSegments = corePart.Split('.');
            if (coreSegments.Length != 3) return false;
            for (int s = 0; s < 3; s++) {
                string part = coreSegments[s];
                if (part.Length == 0) return false;
                for (int i = 0; i < part.Length; i++) {
                    char c = part[i];
                    if (c < '0' || c > '9') return false;
                }
            }
            if (dashIdx >= 0) {
                string prePart = version.Substring(dashIdx + 1);
                if (prePart.Length == 0) return false;
                for (int i = 0; i < prePart.Length; i++) {
                    char c = prePart[i];
                    bool ok = (c >= 'A' && c <= 'Z') ||
                              (c >= 'a' && c <= 'z') ||
                              (c >= '0' && c <= '9') ||
                              c == '.' ||
                              c == '-';
                    if (!ok) return false;
                }
            }
            return true;
        }

        private static bool IsLowerHex(string value, int expectedLen) {
            if (string.IsNullOrEmpty(value) || value.Length != expectedLen) return false;
            for (int i = 0; i < expectedLen; i++) {
                char c = value[i];
                if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
            }
            return true;
        }

        private static bool TryGetAttributes(string targetPath, out FileAttributes attrs) {
            try {
                attrs = File.GetAttributes(targetPath);
                return true;
            } catch (FileNotFoundException) {
                attrs = 0;
                return false;
            } catch (DirectoryNotFoundException) {
                attrs = 0;
                return false;
            }
        }

        private static void AppendJsonString(StringBuilder sb, string value) {
            if (value == null) { sb.Append("null"); return; }
            sb.Append('"');
            for (int i = 0; i < value.Length; i++) {
                char c = value[i];
                switch (c) {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) {
                            sb.Append("\\u");
                            sb.Append(((int)c).ToString("x4"));
                        } else {
                            sb.Append(c);
                        }
                        break;
                }
            }
            sb.Append('"');
        }

        private static void SkipWhitespace(string text, ref int pos) {
            while (pos < text.Length) {
                char c = text[pos];
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') pos++;
                else break;
            }
        }

        private static string ParseJsonString(string text, ref int pos) {
            if (pos >= text.Length || text[pos] != '"') throw new FormatException("Expected string.");
            pos++;
            StringBuilder sb = new StringBuilder();
            while (pos < text.Length) {
                char c = text[pos++];
                if (c == '"') return sb.ToString();
                if (c < 0x20) throw new FormatException("Control char.");
                if (c == '\\') {
                    if (pos >= text.Length) throw new FormatException("Unterminated escape.");
                    char esc = text[pos++];
                    switch (esc) {
                        case '"': sb.Append('"'); break;
                        case '\\': sb.Append('\\'); break;
                        case '/': sb.Append('/'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'u':
                            if (pos + 4 > text.Length) throw new FormatException("Bad unicode.");
                            sb.Append((char)Convert.ToInt32(text.Substring(pos, 4), 16));
                            pos += 4;
                            break;
                        default:
                            throw new FormatException("Bad escape.");
                    }
                } else {
                    sb.Append(c);
                }
            }
            throw new FormatException("Unterminated string.");
        }

        private static string[] ParseStringArray(string text, ref int pos) {
            if (pos >= text.Length || text[pos] != '[') throw new FormatException("Expected '['.");
            pos++;
            List<string> list = new List<string>();
            SkipWhitespace(text, ref pos);
            if (pos < text.Length && text[pos] == ']') { pos++; return list.ToArray(); }
            while (true) {
                SkipWhitespace(text, ref pos);
                list.Add(ParseJsonString(text, ref pos));
                SkipWhitespace(text, ref pos);
                if (pos >= text.Length) throw new FormatException("Unterminated array.");
                if (text[pos] == ']') { pos++; return list.ToArray(); }
                if (text[pos] != ',') throw new FormatException("Expected ','.");
                pos++;
            }
        }

        private static long ParseNonNegativeJsonInt64(string text, ref int pos) {
            if (pos >= text.Length) throw new FormatException("Expected integer.");
            int start = pos;
            if (text[pos] == '0') {
                pos++;
                if (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') throw new FormatException("Leading zero.");
            } else if (text[pos] >= '1' && text[pos] <= '9') {
                while (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') pos++;
            } else {
                throw new FormatException("Invalid integer.");
            }
            if (pos < text.Length && (text[pos] == '.' || text[pos] == 'e' || text[pos] == 'E')) {
                throw new FormatException("Non-integer.");
            }
            long parsed;
            if (!long.TryParse(text.Substring(start, pos - start), NumberStyles.None, CultureInfo.InvariantCulture, out parsed)) {
                throw new FormatException("Overflow.");
            }
            return parsed;
        }

        private static void SkipJsonValue(string text, ref int pos) {
            SkipWhitespace(text, ref pos);
            if (pos >= text.Length) throw new FormatException("Unexpected EOF.");
            char c = text[pos];
            if (c == '"') {
                ParseJsonString(text, ref pos);
            } else if (c == '{') {
                pos++;
                SkipWhitespace(text, ref pos);
                if (pos < text.Length && text[pos] == '}') { pos++; return; }
                while (true) {
                    SkipWhitespace(text, ref pos);
                    ParseJsonString(text, ref pos);
                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length || text[pos] != ':') throw new FormatException("Expected ':'.");
                    pos++;
                    SkipJsonValue(text, ref pos);
                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length) throw new FormatException("Unterminated object.");
                    if (text[pos] == '}') { pos++; return; }
                    if (text[pos] != ',') throw new FormatException("Expected ','.");
                    pos++;
                }
            } else if (c == '[') {
                pos++;
                SkipWhitespace(text, ref pos);
                if (pos < text.Length && text[pos] == ']') { pos++; return; }
                while (true) {
                    SkipJsonValue(text, ref pos);
                    SkipWhitespace(text, ref pos);
                    if (pos >= text.Length) throw new FormatException("Unterminated array.");
                    if (text[pos] == ']') { pos++; return; }
                    if (text[pos] != ',') throw new FormatException("Expected ','.");
                    pos++;
                }
            } else if (c == 't') {
                ConsumeLiteral(text, ref pos, "true");
            } else if (c == 'f') {
                ConsumeLiteral(text, ref pos, "false");
            } else if (c == 'n') {
                ConsumeLiteral(text, ref pos, "null");
            } else if (c == '-' || (c >= '0' && c <= '9')) {
                SkipJsonNumber(text, ref pos);
            } else {
                throw new FormatException("Invalid token.");
            }
        }

        private static void ConsumeLiteral(string text, ref int pos, string literal) {
            if (pos + literal.Length > text.Length ||
                !string.Equals(text.Substring(pos, literal.Length), literal, StringComparison.Ordinal)) {
                throw new FormatException("Invalid literal.");
            }
            pos += literal.Length;
        }

        private static void SkipJsonNumber(string text, ref int pos) {
            if (text[pos] == '-') {
                pos++;
                if (pos >= text.Length) throw new FormatException("Invalid number.");
            }
            if (text[pos] == '0') {
                pos++;
                if (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') throw new FormatException("Leading zero.");
            } else if (text[pos] >= '1' && text[pos] <= '9') {
                while (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') pos++;
            } else {
                throw new FormatException("Invalid number.");
            }
            if (pos < text.Length && text[pos] == '.') {
                pos++;
                if (pos >= text.Length || text[pos] < '0' || text[pos] > '9') throw new FormatException("Invalid fraction.");
                while (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') pos++;
            }
            if (pos < text.Length && (text[pos] == 'e' || text[pos] == 'E')) {
                pos++;
                if (pos < text.Length && (text[pos] == '+' || text[pos] == '-')) pos++;
                if (pos >= text.Length || text[pos] < '0' || text[pos] > '9') throw new FormatException("Invalid exponent.");
                while (pos < text.Length && text[pos] >= '0' && text[pos] <= '9') pos++;
            }
        }
    }
}`;

/**
 * Generates the Windows uninstaller (`uninstall.cmd`) installed into `<installDir>\uninstall.cmd`
 * and registered in `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\JoyMedia`.
 * Holds the shared per-target installer Mutex + `.joy-upgrade.lock` continuously across admission,
 * atomic `.joy-uninstall-journal.json` publication/retry, file-level owned deletion, transient sweep,
 * journal retirement, and post-cleanup host integration removal so interrupted uninstalls remain
 * retryable and unknown user files (such as `resources/user-note.txt`) remain 100% intact.
 */
export function buildUninstallCmd() {
  const psOwnedRootMetadataAndShims = OWNED_ROOT_METADATA_AND_SHIMS.map((rel) => `'${rel}'`).join(
    ', ',
  );
  const psLegacyKnownOwnedFiles = LEGACY_KNOWN_OWNED_FILES.map((rel) => `'${rel}'`).join(', ');

  const hostIntegrationPs = [
    'param([string]$LexicalInstall, [string]$CanonicalInstall)',
    'function Test-PathSameOrInside([string]$Candidate, [string]$RootPath) {',
    '    if ([string]::IsNullOrWhiteSpace($Candidate) -or [string]::IsNullOrWhiteSpace($RootPath)) { return $false }',
    "    $c = $Candidate.Trim().Trim([char]34).Replace('/', '\\').TrimEnd('\\')",
    "    $r = $RootPath.Replace('/', '\\').TrimEnd('\\')",
    '    return ($c -ieq $r -or $c.StartsWith($r + "\\", [System.StringComparison]::OrdinalIgnoreCase))',
    '}',
    'function Test-CommandNamesInstall([string]$CommandText, [string]$RootPath) {',
    '    if ([string]::IsNullOrWhiteSpace($CommandText) -or [string]::IsNullOrWhiteSpace($RootPath)) { return $false }',
    "    $normCmd = $CommandText.Replace('/', '\\')",
    "    $r = $RootPath.Replace('/', '\\').TrimEnd('\\')",
    '    return (',
    '        $normCmd.IndexOf($r + "\\", [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or',
    '        $normCmd.EndsWith($r, [System.StringComparison]::OrdinalIgnoreCase) -or',
    '        $normCmd.EndsWith(($r + [char]34), [System.StringComparison]::OrdinalIgnoreCase)',
    '    )',
    '}',
    '# 1. Remove Apps & Features registration only when InstallLocation (or legacy UninstallString) matches this install.',
    "$uninstallKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\JoyMedia'",
    'if (Test-Path -LiteralPath $uninstallKey) {',
    '    $props = Get-ItemProperty -LiteralPath $uninstallKey -ErrorAction SilentlyContinue',
    "    $regLoc = if ($null -ne $props -and $props.PSObject.Properties['InstallLocation']) { [string]$props.InstallLocation } else { '' }",
    "    $regCmd = if ($null -ne $props -and $props.PSObject.Properties['UninstallString']) { [string]$props.UninstallString } else { '' }",
    '    $removeReg = $false',
    '    if (-not [string]::IsNullOrWhiteSpace($regLoc)) {',
    "        $normLoc = $regLoc.Trim().Trim([char]34).Replace('/', '\\').TrimEnd('\\')",
    '        if ($normLoc -ieq $LexicalInstall -or $normLoc -ieq $CanonicalInstall) {',
    '            $removeReg = $true',
    '        } else {',
    '            try {',
    "                $fullLoc = [System.IO.Path]::GetFullPath($normLoc).TrimEnd('\\', '/')",
    '                if ($fullLoc -ieq $LexicalInstall -or $fullLoc -ieq $CanonicalInstall) { $removeReg = $true }',
    '            } catch { }',
    '        }',
    '    } elseif (-not [string]::IsNullOrWhiteSpace($regCmd)) {',
    '        if ((Test-CommandNamesInstall $regCmd $LexicalInstall) -or (Test-CommandNamesInstall $regCmd $CanonicalInstall)) {',
    '            $removeReg = $true',
    '        }',
    '    }',
    '    if ($removeReg) {',
    '        Remove-Item -LiteralPath $uninstallKey -Recurse -Force -ErrorAction SilentlyContinue',
    '    }',
    '}',
    '# 2. Remove joy:// URL protocol handler only when its command belongs to this install.',
    "$joyProtocolKey = 'HKCU:\\Software\\Classes\\joy'",
    "if (Test-Path -LiteralPath ($joyProtocolKey + '\\shell\\open\\command')) {",
    "    $protoCmd = (Get-ItemProperty -LiteralPath ($joyProtocolKey + '\\shell\\open\\command') -ErrorAction SilentlyContinue).'(default)'",
    '    if ((Test-CommandNamesInstall ([string]$protoCmd) $LexicalInstall) -or (Test-CommandNamesInstall ([string]$protoCmd) $CanonicalInstall)) {',
    '        Remove-Item -LiteralPath $joyProtocolKey -Recurse -Force -ErrorAction SilentlyContinue',
    '    }',
    '}',
    '# 3. Remove Start Menu and Desktop shortcuts only when their target belongs to this install.',
    '$shortcutCandidates = New-Object "System.Collections.Generic.HashSet[string]" ([System.StringComparer]::OrdinalIgnoreCase)',
    "if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) { [void]$shortcutCandidates.Add((Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs\\JOY Media.lnk')) }",
    "if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) { [void]$shortcutCandidates.Add((Join-Path $env:USERPROFILE 'Desktop\\JOY Media.lnk')) }",
    "$resolvedDesktop = [Environment]::GetFolderPath('Desktop')",
    "if (-not [string]::IsNullOrWhiteSpace($resolvedDesktop)) { [void]$shortcutCandidates.Add((Join-Path $resolvedDesktop 'JOY Media.lnk')) }",
    '$wsh = $null',
    'foreach ($lnkPath in $shortcutCandidates) {',
    '    try {',
    '        $la = [System.IO.File]::GetAttributes($lnkPath)',
    '        if ((($la -band [System.IO.FileAttributes]::Directory) -ne 0) -or (($la -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) { continue }',
    '        if ($null -eq $wsh) { $wsh = New-Object -ComObject WScript.Shell }',
    '        $sc = $wsh.CreateShortcut($lnkPath)',
    '        $scTarget = [string]$sc.TargetPath',
    '        $scWork = [string]$sc.WorkingDirectory',
    '        $matchesInstall = (Test-PathSameOrInside $scTarget $LexicalInstall) -or (Test-PathSameOrInside $scTarget $CanonicalInstall) -or ([string]::IsNullOrWhiteSpace($scTarget) -and ((Test-PathSameOrInside $scWork $LexicalInstall) -or (Test-PathSameOrInside $scWork $CanonicalInstall)))',
    '        if ($matchesInstall) { [System.IO.File]::Delete($lnkPath) }',
    '    } catch [System.IO.FileNotFoundException] {',
    '    } catch [System.IO.DirectoryNotFoundException] {',
    '    } catch { }',
    '}',
    '# 4. Remove <install>\\bin and legacy <install> entries from User PATH.',
    "$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')",
    'if (-not [string]::IsNullOrEmpty($userPath)) {',
    "    $target = $LexicalInstall.TrimEnd('\\', '/')",
    "    $bin = $target + '\\bin'",
    "    $canonRoot = $CanonicalInstall.TrimEnd('\\', '/')",
    "    $canonBin = $canonRoot + '\\bin'",
    "    $keptParts = @($userPath -split ';' | Where-Object {",
    "        $_ -ne '' -and",
    "        $_.TrimEnd('\\', '/') -ine $target -and",
    "        $_.TrimEnd('\\', '/') -ine $bin -and",
    "        $_.TrimEnd('\\', '/') -ine $canonRoot -and",
    "        $_.TrimEnd('\\', '/') -ine $canonBin",
    '    })',
    "    $newUserPath = $keptParts -join ';'",
    '    if ($newUserPath -cne $userPath) {',
    "        [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')",
    '    }',
    '}',
  ].join('\n');

  const coreUninstallPs = `# JOY Media Transactional Uninstaller
$ErrorActionPreference = 'Stop'
Set-Location ([System.IO.Path]::GetTempPath())

if (-not ('JoyMedia.UninstallWin32Path' -as [type])) {
    Add-Type -TypeDefinition @'
${UNINSTALL_WIN32_CSHARP_SOURCE}
'@
}

$ownedRootMetadataAndShims = @(${psOwnedRootMetadataAndShims})
$legacyKnownOwnedFiles = @(${psLegacyKnownOwnedFiles})

function Get-EntryAttributesOrNull([string]$TargetPath) {
    try {
        return [System.IO.File]::GetAttributes($TargetPath)
    } catch [System.IO.FileNotFoundException] {
        return $null
    } catch [System.IO.DirectoryNotFoundException] {
        return $null
    }
}

function Test-EntryExists([string]$TargetPath) {
    return ($null -ne (Get-EntryAttributesOrNull $TargetPath))
}

function Test-PathsOverlap([string]$PathA, [string]$PathB) {
    $a = $PathA.Replace('/', '\\').TrimEnd('\\')
    $b = $PathB.Replace('/', '\\').TrimEnd('\\')
    return (
        $a -ieq $b -or
        $a.StartsWith($b + '\\', [System.StringComparison]::OrdinalIgnoreCase) -or
        $b.StartsWith($a + '\\', [System.StringComparison]::OrdinalIgnoreCase)
    )
}

function Get-AncestorChain([string]$PathRoot, [string]$ResolvedTarget) {
    $trimmedRoot = $PathRoot.TrimEnd('\\', '/')
    $normalizedRoot = if ($trimmedRoot.EndsWith(':')) { $trimmedRoot + '\\' } else { $trimmedRoot }
    $chain = New-Object 'System.Collections.Generic.List[string]'
    $cursor = $ResolvedTarget
    while (-not [string]::IsNullOrEmpty($cursor)) {
        $trimmedCursor = $cursor.TrimEnd('\\', '/')
        if ($trimmedCursor -ieq $trimmedRoot) {
            $chain.Add($normalizedRoot)
            break
        }
        $chain.Add($trimmedCursor)
        $parent = [System.IO.Path]::GetDirectoryName($trimmedCursor)
        if ([string]::IsNullOrEmpty($parent) -or $parent -ieq $trimmedCursor) {
            $chain.Add($normalizedRoot)
            break
        }
        $cursor = $parent
    }
    $chain.Reverse()
    return ,$chain
}

function Resolve-CanonicalUninstallTarget([string]$RawTarget, [ref]$LexicalOut) {
    if ([string]::IsNullOrWhiteSpace($RawTarget) -or $RawTarget.TrimEnd('\\', '/') -match '^[a-zA-Z]:$') {
        throw "Refusing to uninstall invalid or root directory path: $RawTarget"
    }
    $lexical = [System.IO.Path]::GetFullPath($RawTarget).TrimEnd('\\', '/')
    $pathRoot = [System.IO.Path]::GetPathRoot($lexical)
    if ([string]::IsNullOrWhiteSpace($pathRoot) -or $lexical -ieq $pathRoot.TrimEnd('\\', '/')) {
        throw "Refusing to uninstall filesystem root directory: $lexical"
    }

    $chain = Get-AncestorChain $pathRoot $lexical
    for ($idx = 0; $idx -lt $chain.Count; $idx++) {
        $component = $chain[$idx]
        $attrs = Get-EntryAttributesOrNull $component
        if ($null -eq $attrs) {
            throw "Uninstall target directory or ancestor does not exist: $component"
        }
        if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refusing to uninstall through symlink or junction directory: $component"
        }
        if (($attrs -band [System.IO.FileAttributes]::Directory) -eq 0) {
            throw "Refusing to uninstall non-directory path: $component"
        }
    }

    $canonical = [JoyMedia.UninstallWin32Path]::ResolveExistingFinalPath($lexical).TrimEnd('\\', '/')
    $canonicalRoot = [System.IO.Path]::GetPathRoot($canonical)
    if ([string]::IsNullOrWhiteSpace($canonicalRoot) -or $canonical -ieq $canonicalRoot.TrimEnd('\\', '/')) {
        throw "Refusing to uninstall canonical filesystem root directory: $canonical"
    }

    if ($env:SystemRoot) {
        $sysRoot = [System.IO.Path]::GetFullPath($env:SystemRoot).TrimEnd('\\', '/')
        if ((Test-PathsOverlap $lexical $sysRoot) -or (Test-PathsOverlap $canonical $sysRoot)) {
            throw "Refusing to uninstall system directory: $lexical"
        }
        if ([System.IO.Directory]::Exists($sysRoot)) {
            $canonicalSysRoot = [JoyMedia.UninstallWin32Path]::ResolveExistingFinalPath($sysRoot).TrimEnd('\\', '/')
            if ((Test-PathsOverlap $lexical $canonicalSysRoot) -or (Test-PathsOverlap $canonical $canonicalSysRoot)) {
                throw "Refusing to uninstall system directory: $lexical"
            }
        }
    }

    $LexicalOut.Value = $lexical
    return $canonical
}

function Get-InstallerMutexName([string]$CanonicalInstall) {
    $normalized = $CanonicalInstall.Replace('/', '\\').TrimEnd('\\').ToLowerInvariant()
    $utf8 = [System.Text.Encoding]::UTF8.GetBytes($normalized)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha.ComputeHash($utf8)
        $hex = ([System.BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
        return ('Local\\JoyMediaInstaller_' + $hex)
    } finally {
        $sha.Dispose()
    }
}

$rawInstallTarget = $env:JOY_MEDIA_INSTALL_DIR
if (-not [string]::IsNullOrWhiteSpace($env:JOY_MEDIA_UNINSTALL_ARG1) -and -not $env:JOY_MEDIA_UNINSTALL_ARG1.StartsWith('-') -and -not $env:JOY_MEDIA_UNINSTALL_ARG1.StartsWith('/')) {
    if ([string]::IsNullOrWhiteSpace($rawInstallTarget) -or (-not (Test-EntryExists (Join-Path $rawInstallTarget '.joy-uninstall-journal.json')) -and -not (Test-EntryExists (Join-Path $rawInstallTarget 'joy-media.exe')))) {
        $rawInstallTarget = $env:JOY_MEDIA_UNINSTALL_ARG1
    }
}

$lexicalInstall = $null
$canonicalInstall = Resolve-CanonicalUninstallTarget $rawInstallTarget ([ref]$lexicalInstall)
$env:JOY_MEDIA_INSTALL_DIR = $lexicalInstall

$mutexName = Get-InstallerMutexName $canonicalInstall
$installerMutex = New-Object System.Threading.Mutex($false, $mutexName)
$mutexOwned = $false
$lockStream = $null
$lockFilePath = [System.IO.Path]::Combine($lexicalInstall, '.joy-upgrade.lock')
$uninstallCompleted = $false

try {
    try {
        $mutexOwned = $installerMutex.WaitOne(2000, $false)
    } catch [System.Threading.AbandonedMutexException] {
        $mutexOwned = $true
    }
    if (-not $mutexOwned) {
        throw "Another JOY Media installer or uninstaller is already modifying the installation directory: $lexicalInstall"
    }

    # Re-verify canonical target ancestry while holding the shared per-target mutex.
    $recheckedLexical = $null
    $recheckedCanonical = Resolve-CanonicalUninstallTarget $rawInstallTarget ([ref]$recheckedLexical)
    if ($recheckedCanonical -ine $canonicalInstall) {
        throw "Installation directory target changed concurrently during uninstall admission: $lexicalInstall"
    }
    $lexicalInstall = $recheckedLexical
    $lockFilePath = [System.IO.Path]::Combine($lexicalInstall, '.joy-upgrade.lock')

    $existingLockAttrs = Get-EntryAttributesOrNull $lockFilePath
    if ($null -ne $existingLockAttrs) {
        if ((($existingLockAttrs -band [System.IO.FileAttributes]::Directory) -ne 0) -or (($existingLockAttrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
            throw "Refusing to open unsafe installer lock entry: $lockFilePath"
        }
    }
    try {
        $lockStream = New-Object System.IO.FileStream(
            $lockFilePath,
            [System.IO.FileMode]::OpenOrCreate,
            [System.IO.FileAccess]::ReadWrite,
            [System.IO.FileShare]::None
        )
    } catch [System.IO.IOException] {
        throw "Refusing to uninstall $lexicalInstall while another installer or uninstaller holds .joy-upgrade.lock."
    } catch [System.UnauthorizedAccessException] {
        throw "Refusing to uninstall $lexicalInstall while another installer or uninstaller holds .joy-upgrade.lock."
    }

    $upgradeJournalPath = [System.IO.Path]::Combine($lexicalInstall, '.joy-upgrade-journal.json')
    if (Test-EntryExists $upgradeJournalPath) {
        throw "Refusing to uninstall $lexicalInstall while an unrecovered upgrade journal is present."
    }

    $orderedOwnedFiles = [JoyMedia.UninstallWin32Path]::ParseValidatedUninstallJournalOrNull($lexicalInstall)
    if ($null -eq $orderedOwnedFiles) {
        $orderedOwnedFiles = [JoyMedia.UninstallWin32Path]::CollectAndOrderOwnedFilesForFreshUninstall(
            $lexicalInstall,
            [string[]]$ownedRootMetadataAndShims,
            [string[]]$legacyKnownOwnedFiles
        )
        [JoyMedia.UninstallWin32Path]::PublishUninstallJournalAtomically($lexicalInstall, $orderedOwnedFiles)
    }

    foreach ($relPath in $orderedOwnedFiles) {
        [void]([JoyMedia.UninstallWin32Path]::DeleteOwnedRelativeFileSafely($lexicalInstall, $relPath))
    }

    [JoyMedia.UninstallWin32Path]::SweepWellFormedTransientControlEntries($lexicalInstall)

    $uninstallJournalPath = [System.IO.Path]::Combine($lexicalInstall, '.joy-uninstall-journal.json')
    $jAttrs = Get-EntryAttributesOrNull $uninstallJournalPath
    if ($null -ne $jAttrs) {
        if ((($jAttrs -band [System.IO.FileAttributes]::Directory) -ne 0) -or (($jAttrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
            throw "Refusing unsafe uninstall journal entry during retirement: $uninstallJournalPath"
        }
        if (($jAttrs -band [System.IO.FileAttributes]::ReadOnly) -ne 0) {
            [System.IO.File]::SetAttributes($uninstallJournalPath, ($jAttrs -band (-bnot [System.IO.FileAttributes]::ReadOnly)))
        }
        [System.IO.File]::Delete($uninstallJournalPath)
    }

    [JoyMedia.UninstallWin32Path]::PruneEmptyAncestorDirectories($lexicalInstall, $orderedOwnedFiles)
    $uninstallCompleted = $true

    # Remove Apps & Features registration, shortcuts, joy:// protocol, and User PATH ONLY AFTER
    # file cleanup and uninstall-journal retirement succeed, while still holding mutex + lock!
    if ($env:JOY_UNINSTALL_HOST_ENABLED -eq '1' -and $env:JOY_UNINSTALL_SKIP_HOST_INTEGRATION -ne '1' -and -not [string]::IsNullOrWhiteSpace($preloadedHostScriptText)) {
        & ([scriptblock]::Create($preloadedHostScriptText)) $lexicalInstall $canonicalInstall
    }
} finally {
    if ($null -ne $lockStream) {
        try {
            $lockStream.Dispose()
        } catch {
            if ($uninstallCompleted) { throw }
        }
        $lockStream = $null
        try {
            $lAttrs = Get-EntryAttributesOrNull $lockFilePath
            if ($null -ne $lAttrs) {
                if ((($lAttrs -band [System.IO.FileAttributes]::Directory) -eq 0) -and (($lAttrs -band [System.IO.FileAttributes]::ReparsePoint) -eq 0)) {
                    if (($lAttrs -band [System.IO.FileAttributes]::ReadOnly) -ne 0) {
                        [System.IO.File]::SetAttributes($lockFilePath, ($lAttrs -band (-bnot [System.IO.FileAttributes]::ReadOnly)))
                    }
                    [System.IO.File]::Delete($lockFilePath)
                } elseif ($uninstallCompleted) {
                    throw "Unexpected non-regular installer lock entry during release: $lockFilePath"
                }
            }
        } catch {
            if ($uninstallCompleted) { throw }
        }
    }
    if ($uninstallCompleted) {
        try {
            $rootAttrs = Get-EntryAttributesOrNull $lexicalInstall
            if ($null -ne $rootAttrs -and (($rootAttrs -band [System.IO.FileAttributes]::Directory) -ne 0) -and (($rootAttrs -band [System.IO.FileAttributes]::ReparsePoint) -eq 0)) {
                if ([System.IO.Directory]::GetFileSystemEntries($lexicalInstall).Length -eq 0) {
                    if (($rootAttrs -band [System.IO.FileAttributes]::ReadOnly) -ne 0) {
                        [System.IO.File]::SetAttributes($lexicalInstall, ($rootAttrs -band (-bnot [System.IO.FileAttributes]::ReadOnly)))
                    }
                    [System.IO.Directory]::Delete($lexicalInstall, $false)
                }
            }
        } catch { }
    }
    if ($mutexOwned) {
        try { $installerMutex.ReleaseMutex() } catch { }
    }
    $installerMutex.Dispose()
}

Write-Host 'JOY Media has been uninstalled.'
`;

  const chunkBase64ForBatchRem = (tag, plainUtf8Text) => {
    const b64 = Buffer.from(plainUtf8Text, 'utf8').toString('base64');
    if (!/^[A-Za-z0-9+/=]+$/.test(b64)) {
      throw new Error(`Unexpected character in Base64 payload for ${tag}`);
    }
    const chunkSize = 900;
    const remLines = [];
    for (let offset = 0; offset < b64.length; offset += chunkSize) {
      remLines.push(`rem ${tag}:${b64.slice(offset, offset + chunkSize)}`);
    }
    return remLines;
  };

  const hostRemLines = chunkBase64ForBatchRem('JOY_UNINSTALL_HOST_B64', hostIntegrationPs);
  const coreRemLines = chunkBase64ForBatchRem('JOY_UNINSTALL_CORE_B64', coreUninstallPs);

  const runTransactionCommand =
    '(goto) 2>nul & powershell.exe -NoProfile -NonInteractive -Command "try { ' +
    '$cmdLines = [System.IO.File]::ReadAllLines($env:JOY_MEDIA_UNINSTALL_CMD_PATH, [System.Text.Encoding]::UTF8); ' +
    '$coreSb = New-Object System.Text.StringBuilder; ' +
    '$hostSb = New-Object System.Text.StringBuilder; ' +
    "foreach ($ln in $cmdLines) { if ($ln.StartsWith('rem JOY_UNINSTALL_CORE_B64:', [System.StringComparison]::Ordinal)) { [void]$coreSb.Append($ln.Substring(27).Trim()) } elseif ($ln.StartsWith('rem JOY_UNINSTALL_HOST_B64:', [System.StringComparison]::Ordinal)) { [void]$hostSb.Append($ln.Substring(27).Trim()) } }; " +
    'if ($coreSb.Length -le 0) { exit 1 }; ' +
    "$preloadedHostScriptText = if ($hostSb.Length -gt 0) { [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($hostSb.ToString())) } else { '' }; " +
    '$ps = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($coreSb.ToString())); ' +
    '& ([scriptblock]::Create($ps)); exit 0 } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }"';

  return [
    '@echo off',
    'cd /d "%TEMP%" || (',
    '    echo Error: Could not change to TEMP directory.',
    '    exit /b 1',
    ')',
    'echo Uninstalling JOY Media...',
    '',
    'set "JOY_MEDIA_UNINSTALL_CMD_PATH=%~f0"',
    'set "INSTALL_DIR=%~dp0"',
    'if "%INSTALL_DIR:~-1%" == "\\" set "INSTALL_DIR=%INSTALL_DIR:~0,-1%"',
    '',
    'if "%INSTALL_DIR%"=="" (',
    '    echo Error: Could not determine install directory.',
    '    exit /b 1',
    ')',
    'set "JOY_MEDIA_UNINSTALL_ARG1=%~1"',
    'if defined JOY_MEDIA_UNINSTALL_TARGET (',
    '    set "JOY_MEDIA_INSTALL_DIR=%JOY_MEDIA_UNINSTALL_TARGET%"',
    ') else (',
    '    set "JOY_MEDIA_INSTALL_DIR=%INSTALL_DIR%"',
    ')',
    'set "JOY_UNINSTALL_HOST_ENABLED=0"',
    'rem BEGIN_JOY_HOST_INTEGRATION',
    ...hostRemLines,
    'set "JOY_UNINSTALL_HOST_ENABLED=1"',
    'rem END_JOY_HOST_INTEGRATION',
    '',
    'echo Cleaning application files...',
    '',
    ...coreRemLines,
    runTransactionCommand,
    '',
  ].join('\r\n');
}
